# AlmaLinux monitoring agent

Run the API migration first and expose the API at a trusted HTTPS address. Include /api in the installer URL when Nginx serves the API under that prefix. Build off the VPS with `npm run package:agent` from the backend. Copy dist/serverpulse-agent.tar.gz to a trusted empty directory on the server and extract it there. The bundle uses Node built-ins and the existing PM2 CLI. No npm install on the VPS is required.

Use Node 22.12+ and the same Linux account, PM2_HOME and executables as the running PM2 daemon. Check with `id -un`, `command -v node`, `command -v pm2` and `echo "${PM2_HOME:-$HOME/.pm2}"`. A root-owned PM2 daemon implies root-level access. Prefer migrating apps to a dedicated account. Never give a different user access to root’s PM2 socket.

Create a server using POST /servers. Within ten minutes run the installer as root from the extracted directory, substituting your values. It prompts for the one-time token, stores a mode 0600 agent credential and starts only the new service.

```sh
bash install.sh appuser https://api.example.org/api /home/appuser/.pm2 /usr/bin/node /usr/local/bin/pm2
systemctl status serverpulse-agent
journalctl -u serverpulse-agent -n 30
```

Verify GET /servers shows a recent snapshot and expected names. The agent reports every 30 seconds. CPU is sampled between reports. Memory, swap and root disk are bytes. Missing PM2 is reported separately from an offline host. The last 20 OOM victims from up to 2,000 current-boot kernel entries in the past hour are included when accessible. Null means no readable journal sample. Raw journal and environment data stay local. Resource samples are retained for 30 days. Application logs require separate opt-in.

## Optional control

The default is monitoring only. To enable commands change SP_CONTROLS to true in /etc/serverpulse-agent.conf and run `systemctl restart serverpulse-agent`. Anyone with the owner's access token can then interrupt any application in this PM2 instance.

POST /servers/:id/commands with owner bearer token and JSON such as `{"id":0,"name":"api","action":"restart"}`. Use a numeric PM2 ID and exact name. Allowed actions are start, stop and restart. Start resumes an existing stopped entry. No script paths or shell commands are accepted. HTTP 202 means queued. GET /servers shows the latest command. Only one command can be outstanding. Unclaimed commands expire after 60 seconds. A claimed command with no response has an uncertain outcome after expiry. Check the snapshot before retrying. Success means PM2 accepted the operation, not that HTTP application health was verified.

Stop monitoring with `systemctl disable --now serverpulse-agent`. Revoke access by deleting the server via the API. Do not share agent.token.

For opt-in automatic recovery, enable SP_CONTROLS and configure each target through the owner's preferences API. Automatic start rechecks the PM2 ID, name and status. Stop through ServerPulse for maintenance or disable recovery before stopping directly in PM2. To upgrade an existing installation, replace only index.js, monitor.js, logs.js and http.js from the newly extracted bundle in /opt/serverpulse-agent and restart serverpulse-agent. Preserve the existing token and configuration.

## Optional application logs

Set SP_LOGS=true in /etc/serverpulse-agent.conf and restart serverpulse-agent. This option works independently of remote controls. Enable only for trusted owners. It allows them to read standard PM2 stdout and stderr files directly inside PM2_HOME/logs. Custom locations, symlinks and hard links are unsupported. Application secrets may still appear despite best-effort filtering. Redact sensitive data in the application before logging it.

The agent polls outbound every five seconds while idle and about every two seconds during an active session. Only an active viewer triggers file reads. Disable SP_LOGS and restart the agent to stop sharing.

## HTTP probes

Add SP_HTTP_FILE=/etc/serverpulse-http.json to /etc/serverpulse-agent.conf and restart serverpulse-agent after installing the new bundle. Create that JSON file first. Make it readable by the agent and writable only by the administrator. Example with two endpoints you operate:

```json
[
  {"name":"payments-ready","url":"http://127.0.0.1:3001/health"},
  {"name":"website","url":"https://example.org/"}
]
```

Replace both examples. Use up to 16 unique stable names and trusted, read-only endpoints. Only HTTPS or plain HTTP on loopback is allowed. No credentials, URL queries or fragments. The agent rereads the file each cycle, requests all endpoints concurrently, waits up to four seconds for headers and discards bodies. It never follows redirects. A 2xx response is healthy. Make readiness endpoints return a failing status when required dependencies are unavailable. HTML content and JSON bodies are not evaluated.

Each report includes name, HTTP status (0 if unavailable), latencyMs and optional network or timeout error. Invalid configuration reports null without stopping other monitoring. To retire checks, remove their entries and send a valid list, including [] for none. This closes removed incidents silently. Missing or invalid configuration preserves open incidents. Use a separate external watchdog to measure reachability outside the VPS.
