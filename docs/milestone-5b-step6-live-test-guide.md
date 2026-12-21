# Milestone 5B step 6: live test guide (owner-run)

This test uses your **real Telegram account**, so only you run it. Claude does not read `.env` and never needs your codes, passwords or session.

**Good to know before you start:**
* The worker only listens. It never sends, marks anything read, or changes your online status.
* Use a chat you control for posting, editing and deleting. The easiest is a **new private test channel you own**. You post from your phone; BucksLink only listens.
* Allowlist only that test chat (plus any signal channel you really want to monitor).

## 0. Before you start
1. Commit and push the step 5 work, so the test runs on committed code.
2. Make sure the Windows clock is synchronised (Telegram Security Guidelines, obligation S-3): **Settings → Time & language → Date & time → Sync now**.
3. PostgreSQL (`buckslink`) must be running, as for the 5A test.

## 1. Switch ingestion on
1. Open `.env` in your editor yourself.
2. Change `TELEGRAM_INGESTION_ENABLED=false` to `TELEGRAM_INGESTION_ENABLED=true`.
3. Save. Do not paste the file anywhere.

## 2. Start the three processes (three terminals, from `D:\Trading\PipSync`)
```powershell
npm run dev:api
```
```powershell
npm run dev --workspace @pipsync/dashboard
```
```powershell
npm run dev:listener
```
If the API or dashboard is already running from before, restart it so it picks up the new `.env`.

## 3. Connect and allowlist
1. Sign in at http://localhost:3000.
2. On the **Telegram Discovery** tab, connect your account (phone, code, 2FA if set), as in the 5A test.
3. Click **Sync Channels** and allowlist your test channel.
4. **Expected:** within about 10 s, the Message Ingestion panel and the Telegram Listener card show **LISTENING**. The worker terminal shows `ingest.connected` and `ingest.catchup_initialised`.

## 4. Live messages
Do each of these from your phone in the test channel. Then click **Refresh** in the dashboard.

| Action | Expected |
|---|---|
| Post `SELL XAUUSD @ 4185` / `SL 4193` / `TP1 4178` | The message appears in the timeline, a signal is created, and the chat's "Last received" updates |
| Edit that message (e.g. add `TP2 4170`) | The message shows the edit, and the signal is updated |
| Post an ordinary non-signal message | Stored as a message, with no signal |
| Post in a chat that is **not** allowlisted | Nothing appears in BucksLink |
| Delete the signal message | The text is replaced by "Deleted at source…", and the signal shows **SOURCE DELETED** |

## 5. Recovery after downtime (step 3b)
1. Stop the worker with **Ctrl+C**. The panel should show **NOT LISTENING**.
2. Post 2–3 messages in the test channel while it is stopped.
3. Wait at least 3 minutes, then start it again with `npm run dev:listener`.
4. **Expected:**
   * the panel briefly shows **CATCHING UP**, then LISTENING;
   * the messages you posted while it was down appear;
   * the worker logs `ingest.catchup_completed` with `recovered` greater than 0.
   * If Telegram could not supply them, a gap appears under "Gaps in the last 7 days" instead. Note which one happened.

## 6. Optional: crash detection
Close the worker's terminal window (a hard kill, not Ctrl+C). After about 60 s the panel should show **NO HEARTBEAT**. Start the worker again afterwards.

## 7. Finish
* To pause ingestion, stop the worker (Ctrl+C) or set `TELEGRAM_INGESTION_ENABLED=false` again.
* To stop completely, use **Disconnect Account**. It logs the session out and turns off your allowlisted chats.

## What to send back to Claude
Send only **pass/fail per row above, plus any error codes or log event names** shown in the worker terminal (e.g. `ingest.backoff`, `FLOOD_WAIT_30`). Do **not** paste message text from real signal channels, `.env` values, codes or passwords.

With your OK, Claude can then check the database **read-only**: counts of stored messages, gaps and the saved position, never message content. That check corroborates the result, as for 5A.
