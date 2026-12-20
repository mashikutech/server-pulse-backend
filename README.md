# ServerPulse API

The central Express service stores accounts, server ownership and the latest agent report in MySQL. It binds to loopback. Keep it behind HTTPS and host it independently from monitored machines.

## Local setup

Use Node.js 22.12+ on the 22 LTS line and a dedicated empty MySQL database. Give the migration user schema privileges on that database only.

1. Run `npm ci` and copy `.env.example` to `.env`.
2. Update DATABASE_URL with URL-encoded credentials. Generate JWT_SECRET with `openssl rand -hex 32`.
3. Run `npm run migrate`, then `npm run build` and `npm start`. Use `npm run dev` for development.
4. Check `curl http://127.0.0.1:3000/health`. This route checks MySQL connectivity.

For integration tests, use a separate database ending in `_test`. Copy the example to `.env.test`, fill both settings, and run `node --env-file=.env.test node_modules/prisma/build/index.js migrate deploy` followed by `npm test`. Unset any exported DATABASE_URL first. The test creates and removes its own users.

## API

Send JSON. Authenticated requests use `Authorization: Bearer <token>`.

| Method and path | Token | Input and result |
|---|---|---|
| POST /auth/register/request | none | email, phone and password (12–256 characters). Sends a verification SMS |
| POST /auth/register | none | Same fields plus code. Creates the account after verification |
| GET /profile | access | Returns email, phone and phoneVerifiedAt |
| POST /profile/phone/request | access | phone and current password. Sends a code to the proposed number |
| POST /profile/phone/verify | access | Same fields plus code. Replaces the recovery number |
| POST /auth/login | none | Email and password. Returns accessToken for 15 minutes |
| POST /servers | access | name. Returns id and single-use enrollmentToken valid for 10 minutes |
| POST /agent/enroll | enrollment | Empty JSON object. Save the returned agentToken securely |
| POST /agent/heartbeat | agent | Send the report below every 30 seconds. Returns 204 |
| GET /servers | access | Owned servers with status, lastSeen and latest snapshot |
| DELETE /servers/:id | access | Removes a server and revokes its agent token |

Example report with memory values in bytes

```json
{
  "ramTotal": 1825361100, "ramAvailable": 374341632,
  "swapTotal": 2415919104, "swapFree": 2147483648,
  "processes": [
    {"id": 1, "name": "api", "status": "online", "restarts": 0, "memory": 75161928}
  ]
}
```

Status is pending until the first report. At 90 seconds without a report it becomes offline on the next read. Offline means contact was lost. A stale snapshot cannot establish which applications are still running. An expired or lost enrollment token requires deleting and adding the server again.

See [Agent setup and PM2 commands](agent/README.md). The incident scanner and SMS worker run inside the API process. Before exposing registration publicly, configure trusted proxy boundaries and abuse protection, configure SMS recovery and verify email ownership. Never send SSH or database credentials in reports.

## Incidents and Beem SMS

Apply migrations with `npm run migrate` on the intended database before starting the updated API. Host the API and database independently of monitored VPSs. If this API is down its own worker cannot send alerts.

Use the owner's access token for these routes.

- GET /servers/:id/incidents?status=open returns up to 50 newest incidents with notification attempts. Use status=resolved or all, and before=<last incident UUID> for pagination.
- POST /servers/:id/incidents/:incidentId/acknowledge records acknowledgement. Current faults close when healthy. Acknowledging a one-time OOM event closes it without claiming that the victim recovered.

The scanner checks every 10 seconds for servers silent for 90 seconds after their first heartbeat. Reports trigger PM2, missing or non-online process, kernel OOM, RAM and root disk checks. Free space and available RAM trigger below 10% and recover at 15%. A successful ServerPulse stop suppresses stopped-state alerts until the entry returns online. External stops may still alert. A missing application recovers when the same name and PM2 ID return online. An OOM report can identify a killed mysqld process. There is no independent MySQL availability probe.

### Enable paid notifications

Keep the four BEEM settings in the backend .env only. Use an approved sender and the [Beem SMS API](https://beem.africa/sms-api/). Use the owner UUID returned at registration, never a server UUID. Replace both example values with approved details before enabling and restart the API.

```dotenv
SMS_RECIPIENTS='{"00000000-0000-4000-8000-000000000001":"+255700000001"}'
SMS_ENABLED=true
```

The worker skips disabled or unmapped recipients, acknowledged or already resolved alerts and recoveries without a submitted alert. Skipped messages are not replayed. One alert and one recovery are queued per outage. A rolling guard limits each owner to 20 recent sending, failed, unknown or submitted jobs per hour. Deleting a server removes its history. HTTP 429 retries after one and two minutes. Ambiguous results, including timeouts, become unknown to avoid duplicate charges. Submitted means Beem accepted the request. Handset delivery reports are not integrated. Message times are UTC.

## Recovery and SMS preferences

Apply the preferences migration with `npm run migrate` before starting the new API. Deploy the updated agent bundle before enabling automatic recovery. Keep SP_CONTROLS=false until operator approval. No PM2 configuration change is needed.

Use an owner bearer token with GET /servers/:id/preferences. PUT to the same path replaces the whole document. Read it first and preserve unrelated rules. Omitted fields reset to defaults. Use the numeric PM2 ID and exact name from the latest server snapshot. Unknown new targets return 409. Example opt-in for one application:

```json
{
  "smsEnabled": true,
  "smsKinds": ["offline", "pm2", "process", "oom", "memory", "disk"],
  "recoverySms": true,
  "applications": [
    {
      "id": 0,
      "name": "ecards-api",
      "monitor": true,
      "sms": true,
      "autoRecover": true,
      "failures": 3,
      "cooldownSeconds": 300,
      "attemptsPerHour": 3
    }
  ]
}
```

- Unlisted applications have monitoring and process SMS enabled, automatic recovery disabled. The existing SMS_ENABLED switch and operator-approved recipient map still apply. Muting SMS preserves history. Disabling monitoring closes outstanding process incidents on the next report without a recovery SMS. Host and OOM alerts are separate categories.
- Recovery requires 2–10 consecutive stopped or errored samples, working PM2 and local agent controls. The default is 3 reports, 300 seconds between attempts (60–3600 allowed), and 3 attempts per rolling hour (1–5 allowed). Queuing counts against the budget even if a command expires or gets cancelled.
- Recovery never recreates missing scripts or restarts a healthy process. A successful ServerPulse stop suppresses recovery until resumed. Direct PM2 stops are indistinguishable from faults. Disable recovery before external maintenance.
- Only one command runs per server. A settings update cancels unclaimed automatic commands and resets failure streaks. Already claimed commands may finish. GET /servers shows the latest command with automatic=true for recovery. The incident stays open until PM2 reports online. This does not verify an HTTP endpoint.

## Resource history

Apply the metrics migration before starting the API. History begins with new heartbeats. The latest report in each UTC minute provides a host sample and PM2 measurements. Gaps represent missing reports. The API keeps 30 days of history and prunes expired rows in batches. Deleting a server also removes its samples.

GET /servers/:id/metrics accepts UTC ISO strings from (inclusive) and to (exclusive), and limit from 1 to 500. Defaults are the last 24 hours, newest 240 samples. Each page is chronological. To fetch older data reuse the response from value and set to to the returned nextTo until null. Pass both processId and name to include one application, for example `?processId=0&name=ecards-api`. A missing application returns null. Host fields include CPU percent, uptime seconds, total and available RAM, free and total swap and root disk bytes. Process fields include CPU percent, memory bytes, PID, status and restart count.

## Live PM2 logs

Deploy the updated agent and opt in with SP_LOGS=true. Use an authenticated streaming GET with an owner bearer header. Example using an existing access token and server UUID:

```sh
curl -N -H "Authorization: Bearer $ACCESS_TOKEN" "$API/servers/$SERVER_ID/logs?id=0&name=ecards-api&stream=stderr"
```

The exact numeric PM2 id and URL-encoded name are required. Stream defaults to stdout. Server-sent events named logs contain JSON arrays of lines. The unavailable event ends the session when the agent cannot read the file. HTTP 409 indicates an unavailable target or a busy session. Disable proxy buffering. Close the stream when leaving the viewer.

One viewer per server, for five minutes or until JWT expiry. Use one API process because sessions live in memory. No log text is persisted by ServerPulse. This is a best-effort tail of the newest 8 KiB, at most 30 complete lines per poll and 1,024 characters per line. Bursts or reconnects may skip or repeat lines. Keep secrets out of application logs.

## HTTP health and Expo notifications

Run `npm run migrate` on the intended database before starting this version. Rebuild and install the [agent](agent/README.md#http-probes) for HTTP probes. GET /servers returns snapshot.http and history includes host.http. Two consecutive failed reports less than 90 seconds apart open an http incident. One successful report resolves it. An HTTP failure alone never starts or restarts a process.

The mobile client must obtain permission and its project-specific Expo token. Use the owner bearer token for these requests.

- POST /devices with `{"platform":"android","token":"ExpoPushToken[example]"}` or platform ios. Save the returned id. The same token on the same account returns the existing registration. A token registered elsewhere returns 409. Each account can register up to ten devices.
- GET /devices returns IDs and platforms only. DELETE /devices/:id unregisters a device. Unregister before logout or account switching. Replace the old registration when a token changes.
- GET and PUT /servers/:id/preferences support pushEnabled, recoveryPush, pushKinds and an optional push boolean per PM2 application. Defaults enable all categories for registered devices. Include http in pushKinds and smsKinds for HTTP alerts. Existing saved category lists require explicit opt-in to new categories. HTTP checks are independent of PM2 rules. PUT replaces the whole document.

Configure APNs and FCM in the mobile Expo project. If Expo enhanced push security is enabled, set EXPO_ACCESS_TOKEN in the backend environment only. Device tokens are stored in MySQL. Protect the database and backups. Push payloads include server name, incident kind and subject, which may appear on lock screens.

Each incident notification includes pushes with per-device state, attempts and updatedAt. Submitted means Expo issued a ticket. The worker queries receipts after 15 minutes. Accepted means the downstream provider accepted the message, not confirmation on the phone. Invalid registrations are removed along with their push records. Ambiguous submissions are marked unknown without resending. Rate limits get up to three submission attempts. See [Expo push delivery](https://docs.expo.dev/push-notifications/sending-notifications/).

## Phone verification and password recovery

Set SMS_ENABLED=true with the existing BEEM_URL, BEEM_API_KEY, BEEM_SECRET_KEY and BEEM_SOURCE_ADDR in the backend environment. No per-user environment changes are required for verified accounts. Beem charges for verification messages. The alert worker still uses SMS_RECIPIENTS separately.

Deploy the migration and API before updating the mobile client. Older clients can log in but cannot create accounts without verification. Existing users can add their number under Account. The optional SMS_RECOVERY_RECIPIENTS mapping is retained for legacy accounts without a verified phone only. Remove obsolete entries after enrollment. A mapped number stays reserved for the specified account. Never use a shared operational number for recovery.

Use an international number including country code, or Tanzanian 06/07 local format. Store the eight-digit code as a string on the client. Submit within ten minutes. Only five incorrect attempts are allowed. The backend stores a keyed digest and enforces a 60-second cooldown per number. Verification requests are limited to six per IP per 15 minutes and 100 per API process per hour. Apply additional provider spend controls before public enrollment. SMS verification confirms the phone, not ownership of the supplied email.

The profile operation requires the current password at both steps. Pending changes leave the old phone active. Successful changes invalidate outstanding password reset codes. Neither reset requests nor incident preferences can redirect recovery SMS.

Run `npm run build` and `npm run migrate` before starting the updated API. Restart with `pm2 restart serverpulse --update-env`. The agent needs no update.

- POST /auth/forgot-password accepts email as the account identifier. A 202 response is identical for known and unknown addresses. It does not confirm SMS delivery. Requests are limited to eight per IP in 15 minutes and one SMS per account per minute. Delivery is asynchronous. If submission fails, check Beem credentials, sender approval and balance, then request a fresh code after one minute.
- POST /auth/reset-password accepts email, code (eight-digit string including leading zeros) and password (12–256 characters). The latest code is valid for ten minutes and at most five incorrect attempts. A successful reset consumes the code and returns 204. Existing access tokens fail on subsequent authenticated requests. Existing agent credentials and device registrations are unaffected. Already-open log streams can continue until their normal timeout.

Keep JWT_SECRET private and stable across all API processes. Do not log request bodies. Neither reset codes nor passwords belong in URLs.
