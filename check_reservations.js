/**
 * chase-lounge-watcher: check_reservations.js
 *
 * Logs into chasegetsyoucloser.com, navigates to the MSG reservation page,
 * scrapes all event rows, diffs against the previously-seen snapshot, and
 * emails hank.deal@gmail.com when a NEW YORK RANGERS event:
 *   - Appears for the first time, OR
 *   - Flips from "Waitlist" → "Reserve" (spot opened up)
 *
 * All events are still saved to the snapshot file — only alerting is
 * filtered to Rangers. This ensures the diff stays accurate for every event.
 *
 * Selectors are derived from the real page HTML.
 * Run via cron every 30 minutes (see crontab.txt).
 */

const { chromium } = require("playwright");
const nodemailer   = require("nodemailer");
const fs           = require("fs");
const path         = require("path");

// ---------------------------------------------------------------------------
// Config — all sensitive values come from environment.sh (sourced by cron)
// ---------------------------------------------------------------------------
const LOGIN_URL    = "https://chasegetsyoucloser.com/login/";
const MSG_URL      = "https://chasegetsyoucloser.com/madison-square-garden";
const EMAIL        = process.env.CHASE_EMAIL;
const PASSWORD     = process.env.CHASE_PASSWORD;
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || "hank.deal@gmail.com";
const SMTP_USER    = process.env.SMTP_USER;
const SMTP_PASS    = process.env.SMTP_PASS;

// Persists the last-seen reservation snapshot between cron runs
const SEEN_FILE = path.join(__dirname, "seen_reservations.json");

// ---------------------------------------------------------------------------
// Persistence helpers
// ---------------------------------------------------------------------------

/** Returns a map of { [scheduleId]: reservationObject } from the saved file. */
function loadSeen() {
  try {
    if (fs.existsSync(SEEN_FILE)) {
      return JSON.parse(fs.readFileSync(SEEN_FILE, "utf8"));
    }
  } catch (err) {
    console.error("Warning: could not read seen file:", err.message);
  }
  return {};
}

/** Saves the current snapshot map to disk. */
function saveSeen(map) {
  fs.writeFileSync(SEEN_FILE, JSON.stringify(map, null, 2), "utf8");
}

// ---------------------------------------------------------------------------
// Rangers filter
// ---------------------------------------------------------------------------

/**
 * Returns true if a reservation row is a New York Rangers event.
 * Matches the event name text (bold span) and the button's data-pt-name
 * attribute — both populated from the server. Case-insensitive.
 *
 * Rangers games show as e.g. "New York Rangers" in the event name span.
 * The site description also mentions the Knicks and Rangers by name, so
 * a simple "ranger" substring match is safe and future-proof.
 */
function isRangersEvent(res) {
  const haystack = `${res.eventName} ${res.ptName || ""}`.toLowerCase();
  return haystack.includes("ranger");
}

// ---------------------------------------------------------------------------
// Diff logic
// ---------------------------------------------------------------------------

/**
 * Compare previous and current snapshots.
 * Returns alerts only for New York Rangers events:
 *   - New Rangers event (scheduleId not seen before)
 *   - Rangers event status changed from "Waitlist" → "Reserve"
 *
 * NOTE: All events are still saved to seen_reservations.json so the
 * full snapshot stays accurate regardless of the alert filter.
 *
 * @param {Object} previous  map of scheduleId → reservation
 * @param {Object} current   map of scheduleId → reservation
 * @returns {Array}
 */
function diffReservations(previous, current) {
  const alerts = [];

  for (const [id, res] of Object.entries(current)) {
    // Only alert for Rangers games — all others are silently tracked
    if (!isRangersEvent(res)) {
      console.log(`  [SKIP] Non-Rangers event: ${res.eventName} (${res.date})`);
      continue;
    }

    if (!previous[id]) {
      // Brand-new Rangers event
      alerts.push({ type: "NEW_EVENT", reservation: res });
    } else if (
      previous[id].buttonText === "Waitlist" &&
      res.buttonText === "Reserve"
    ) {
      // Spot opened up on an existing Rangers event
      alerts.push({ type: "NOW_AVAILABLE", reservation: res });
    }
  }

  return alerts;
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

async function sendEmail(alerts) {
  if (!SMTP_USER || !SMTP_PASS) {
    console.error(
      "SMTP_USER / SMTP_PASS not set — skipping email. Check environment.sh."
    );
    return;
  }

  const transporter = nodemailer.createTransport({
    service: "gmail",
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  const lines = alerts.map((a) => {
    const r     = a.reservation;
    const label = a.type === "NEW_EVENT" ? "🆕 New Rangers event" : "✅ Spot now available";
    return `  ${label}: ${r.eventName} @ ${r.venue}\n    ${r.date} | ${r.time}\n    Status: ${r.buttonText}`;
  });

  const mailOptions = {
    from: `"Chase Lounge Watcher" <${SMTP_USER}>`,
    to: NOTIFY_EMAIL,
    subject: `🏒 Rangers Chase Lounge alert — ${alerts.length} update(s)`,
    text: [
      "New York Rangers — Chase Lounge MSG update:",
      "",
      ...lines,
      "",
      `Book now → ${MSG_URL}`,
      "",
      "— Chase Lounge Watcher",
    ].join("\n"),
    html: [
      "<h2>🏒 New York Rangers — Chase Lounge Update</h2>",
      "<table border='1' cellpadding='6' cellspacing='0' style='border-collapse:collapse;font-family:sans-serif'>",
      "  <tr style='background:#0038a8;color:#fff'>",
      "    <th>Type</th><th>Event</th><th>Venue</th><th>Date</th><th>Time</th><th>Status</th>",
      "  </tr>",
      ...alerts.map((a) => {
        const r     = a.reservation;
        const badge = a.type === "NEW_EVENT"
          ? "<span style='color:navy'>🆕 New</span>"
          : "<span style='color:green'>✅ Available</span>";
        return `  <tr><td>${badge}</td><td>${r.eventName}</td><td>${r.venue}</td><td>${r.date}</td><td>${r.time}</td><td>${r.buttonText}</td></tr>`;
      }),
      "</table>",
      `<p><a href="${MSG_URL}" style="background:#0038a8;color:#fff;padding:8px 16px;text-decoration:none;border-radius:4px">Reserve Now</a></p>`,
      "<p style='color:#888;font-size:12px'>— Chase Lounge Watcher (Rangers alerts only)</p>",
    ].join("\n"),
  };

  await transporter.sendMail(mailOptions);
  console.log(`✉  Email sent to ${NOTIFY_EMAIL} (${alerts.length} Rangers alert(s)).`);
}

// ---------------------------------------------------------------------------
// Playwright scraper
// ---------------------------------------------------------------------------

async function scrape() {
  if (!EMAIL || !PASSWORD) {
    console.error("CHASE_EMAIL or CHASE_PASSWORD not set. Source environment.sh first.");
    process.exit(1);
  }

  const browser = await chromium.launch({
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) " +
      "AppleWebKit/537.36 (KHTML, like Gecko) " +
      "Chrome/124.0.0.0 Safari/537.36",
  });

  const page = await context.newPage();

  try {
    // ------------------------------------------------------------------
    // Step 1: Login
    // Selectors from real HTML:
    //   input#email, input#password
    //   input#agreeToPrivacy, input#agreeToTerms
    //   button[type="submit"] ("Log in")
    // ------------------------------------------------------------------
    console.log("[1/3] Navigating to login page…");
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30_000 });
    // Wait for the form to be interactive before filling it
    await page.waitForSelector("#email", { timeout: 10_000 });

    await page.fill("#email",    EMAIL);
    await page.fill("#password", PASSWORD);

    // Check both required checkboxes
    await page.check("#agreeToPrivacy");
    await page.check("#agreeToTerms");

    await Promise.all([
      page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 }),
      page.click('button[type="submit"]'),   // "Log in"
    ]);

    console.log("[1/3] Logged in →", page.url());

    // ------------------------------------------------------------------
    // Step 2: Home page → click the MSG "Reserve Now" card link
    // From real HTML: <a href="/madison-square-garden" ...>Reserve Now</a>
    // The card with data-venueid="4" is MSG (New York, NY).
    // Target the anchor directly by its href — most stable selector.
    // ------------------------------------------------------------------
    console.log("[2/3] Clicking MSG 'Reserve Now'…");

    // Guard: if the login redirected us directly to MSG already, skip
    if (!page.url().includes("madison-square-garden")) {
      await Promise.all([
        page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30_000 }),
        page.click('a[href="/madison-square-garden"]'),
      ]);
    }

    console.log("[2/3] On MSG page →", page.url());

    // ------------------------------------------------------------------
    // Step 3: Scrape all reservation rows (Rangers + non-Rangers)
    // From real HTML, each event is a <tr> containing:
    //   - span[style*="font-weight:bold"] — event name (e.g. "New York Rangers")
    //   - span[style*="font-size:.9em"]   — venue name
    //   - span[style*="font-size:.8em"]   — "Date | Time - Time"
    //   - a.js-reserve with:
    //       data-scheduleid  — unique stable ID per slot
    //       data-pt-name     — e.g. "Reserve New York Rangers"
    //       inner text       — "Reserve" or "Waitlist"
    // ------------------------------------------------------------------
    console.log("[3/3] Scraping event rows…");

    await page.waitForSelector("table.table tbody tr", { timeout: 15_000 });

    const reservations = await page.evaluate(() => {
      const rows    = Array.from(document.querySelectorAll("table.table tbody tr"));
      const results = [];

      for (const row of rows) {
        // Event name — bold span
        const nameEl  = row.querySelector("span[style*='font-weight:bold']");
        // Venue — sibling span (not bold)
        const venueEl = row.querySelector("span[style*='font-size:.9em']:not([style*='font-weight'])");
        // Date + time — smaller span
        const dtEl    = row.querySelector("span[style*='font-size:.8em']");
        // Reserve/Waitlist anchor
        const btnEl   = row.querySelector("a.js-reserve");

        if (!btnEl) continue;   // skip rows without an action button

        const rawDatetime = dtEl ? dtEl.innerText.trim().replace(/\s+/g, " ") : "";
        // Split "Tuesday, June 23, 2026 | 6:30 PM - 8:30 PM" into date / time
        const [datePart = "", timePart = ""] = rawDatetime.split("|").map(s => s.trim());

        results.push({
          scheduleId:  btnEl.dataset.scheduleid || "",
          ptName:      btnEl.dataset.ptName     || "",   // e.g. "Reserve New York Rangers"
          eventName:   nameEl  ? nameEl.innerText.trim()  : "Unknown Event",
          venue:       venueEl ? venueEl.innerText.trim() : "Madison Square Garden",
          date:        datePart,
          time:        timePart,
          buttonText:  btnEl.innerText.trim(),   // "Reserve" or "Waitlist"
          buttonClass: btnEl.className,          // btn-primary vs btn-danger
        });
      }

      return results;
    });

    console.log(`[3/3] Found ${reservations.length} event row(s).`);
    return reservations;

  } finally {
    await browser.close();
  }
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------
(async () => {
  const timestamp = new Date().toISOString();
  console.log(`\n=== Chase Lounge Watcher — ${timestamp} ===`);

  let rows;
  try {
    rows = await scrape();
  } catch (err) {
    console.error("Scrape failed:", err);
    process.exit(1);
  }

  // Build a map keyed by stable scheduleId — includes ALL events
  const current = {};
  for (const r of rows) {
    if (r.scheduleId) current[r.scheduleId] = r;
  }

  const previous = loadSeen();
  const alerts   = diffReservations(previous, current);

  if (alerts.length === 0) {
    console.log("No Rangers changes detected. Nothing to send.");
  } else {
    console.log(`🏒 ${alerts.length} Rangers change(s) detected:`);
    for (const a of alerts) {
      const r = a.reservation;
      console.log(`  [${a.type}] ${r.eventName} — ${r.date} ${r.time} (${r.buttonText})`);
    }
    await sendEmail(alerts);
  }

  // Always persist the full snapshot (all events) so next run diffs correctly
  saveSeen(current);

  console.log(`=== Run complete ===\n`);
})();
