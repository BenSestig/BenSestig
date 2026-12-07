# Madrid tennis bot

Books a municipal tennis court in El Retiro every Saturday at 10:00 on
[deportesweb.madrid.es](https://deportesweb.madrid.es/DeportesWeb/), the website
behind the Madrid Móvil sports bookings. It signs in with your email and password
and pays from your **monedero virtual** (the account's prepaid wallet), so no bank
approval is needed and nobody has to click anything.

What you want is in `config.json`: sport, centre, court name, weekday, time, the
most it may pay, and how to pay.

## Status

- **Sign-in works.** Tested against the live site.
- **The booking steps are a first guess.** The booking pages only show up after
  signing in, so the clicks after that (reservations → tennis → Retiro → date →
  10:00 → pay) haven't been checked on the real pages yet. Step 3 below maps them
  so the bot can be fixed where it guessed wrong.

## One-time setup

1. **Account:** you need a deportesweb account with email and password (the
   "Correo y contraseña" option on the sign-in page).
2. **Monedero:** top up the monedero in "Mi cuenta". The bot only pays from it
   and stops rather than use a card.
3. **Install** (needs Node.js 18 or newer):

   ```bash
   cd madrid-tennis-bot
   npm install
   npx playwright install chromium
   cp .env.example .env    # then put your email and password in .env
   chmod 600 .env
   ```

4. **Map the booking pages once:**

   ```bash
   npm run discover
   ```

   This signs in and saves screenshots and page text to `discover/`. It books
   nothing. These files show your account, so they stay on your machine (git
   ignores them).

5. **Dry run:** `npm run dry-run` goes through every step up to the 10:00 slot and
   books nothing. Add `--headed` to watch it: `node book.js --headed`.

## Run it automatically

`node book.js --book` books next Saturday and exits. It writes
`runs/booked-<date>` after a booking, so running it again for the same Saturday
does nothing. That makes it safe to run often.

Courts can be booked up to 7 days ahead. The hour new days open isn't published
anywhere I could find, so run it every 30 minutes on Saturday and Sunday mornings
until a booking goes through. With `crontab -e` on a Mac or Linux machine that is
set to Madrid time:

```
*/30 0-11 * * 6,0 cd /path/to/madrid-tennis-bot && /usr/local/bin/node book.js --book >> cron.log 2>&1
```

Use the output of `which node` for the node path. The computer has to be on and
awake at those times.

Exit codes: `0` booked or nothing to do, `2` the slot isn't bookable right now
(not open yet, or taken), `1` something else went wrong. Every run saves
screenshots to `runs/<time>/`.

## Safety limits

- Pays only from the monedero. If the page asks for a card, it stops.
- Stops if a price on the page is above `maxPriceEuros`.
- In dry runs it dismisses any "are you sure?" dialog, so a dry run can't book.
- The city's terms may not allow automated bookings. Use it at your own risk to
  your account.
