# Chase Lounge MSG Reservation Watcher

Monitors the Chase Lounge Madison Square Garden reservation page every 30 minutes and emails **hank.deal@gmail.com** whenever new slots appear.

---

## Files

| File | Purpose |
|---|---|
| `environment.sh` | Credentials & config (never commit this) |
| `check_reservations.js` | Playwright scraper + diff + emailer |
| `package.json` | Node dependencies |
| `seen_reservations.json` | Auto-created; tracks already-seen slots |
| `crontab.txt` | Cron schedule instructions |

---

## Setup

### 1. Install dependencies

```bash
npm install
npx playwright install chromium
```

### 2. Fill in credentials

Edit `environment.sh`:

```bash
export CHASE_EMAIL="you@example.com"
export CHASE_PASSWORD="yourpassword"
export SMTP_USER="your_gmail@gmail.com"
export SMTP_PASS="your_gmail_app_password"   # see note below
```

> **Gmail App Password**: If your Gmail has 2-Factor Authentication (recommended),
> you need an App Password instead of your real password.
> Create one at: https://myaccount.google.com/apppasswords
> Select "Mail" + "Other (custom name)" → copy the 16-char password.

Lock down the file:
```bash
chmod 600 environment.sh
```

### 3. Test a manual run

```bash
source environment.sh
node check_reservations.js
```

You should see console output like:
```
=== Chase Lounge Watcher run at 2026-06-23T18:00:00.000Z ===
[1/3] Navigating to login page…
[1/3] Logged in. Current URL: https://chasegetsyoucloser.com/login/home.html
[2/3] Looking for MSG 'Reserve now' button…
[2/3] On MSG reservation page. URL: https://chasegetsyoucloser.com/login/msg.html
[3/3] Scraping reservation slots…
[3/3] Found 4 reservation entries.
No new reservations found. Nothing to send.
=== Run complete ===
```

On the very first run, **all current slots are saved** and no email is sent (they're treated as "old"). From the second run onward, only genuinely new slots trigger an email.

### 4. Install the cron job

```bash
crontab -e
```

Paste this line (update paths):
```
*/30 * * * * . /full/path/to/environment.sh && /usr/bin/node /full/path/to/check_reservations.js >> /var/log/chase-watcher.log 2>&1
```

Find your node path: `which node`

Check the log anytime:
```bash
tail -f /var/log/chase-watcher.log
```

---

## How it works

```
Cron (every 30 min)
      │
      ▼
  source environment.sh
      │
      ▼
  Playwright (headless Chromium)
      ├─ GET login page
      ├─ Fill email + password
      ├─ Check both checkboxes (Stova privacy + terms)
      ├─ Click "Log in"
      ├─ Click "Reserve now" in the MSG section
      └─ Scrape all reservation entries on msg.html
      │
      ▼
  Load seen_reservations.json  ──► diff ──► new slots?
      │                                          │
      │                                    YES   ▼
      │                              Send email to hank.deal@gmail.com
      │
      ▼
  Save updated seen_reservations.json
```

---

## Resetting the baseline

If you want to re-alert on all currently visible slots, just delete the seen file:

```bash
rm seen_reservations.json
```

The next run will treat everything as new and send an email.
