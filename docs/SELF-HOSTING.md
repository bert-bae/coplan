# Self-hosting Coplan

Run one Coplan daemon on a server (a home lab box, a cloud VM) and point the
agents on your desktop and laptop at it. Every plan, task list and the board
live in one place, behind one dashboard, whichever machine the agent runs on,
and you can open it from any device, your phone included.

```
desktop / laptop                         server
 Claude Code ── hooks, MCP, CLI ──┐
   COPLAN_REMOTE + COPLAN_TOKEN   ├──▶ access method ──▶ coplan daemon
 browser, phone ── dashboard ─────┘    (tunnel, TLS)      127.0.0.1:4321
```

Coplan is single-owner: one server per person. It has no user accounts. A
browser signs in with a key, a one-time code, or the identity a single
sign-on proxy vouches for.

**What is shared, and what is not.** Plans, tasks, comments, the board and the
UI are on the server. The server cannot see a client's repository, so the
client sends what it needs: the repository's `.coplan/config.json` (with each
MCP call) and its git `HEAD` (when a task starts). Until a session's first MCP
call the server uses default config. Your own global defaults
(`coplan.json`, `instructions/`) are read from the *server's* home, not the
client's. Plan-file export (`.coplan/plans/`) is for headless sessions only and
is not done for remote ones.

## 1. Run the daemon

Every client sends a secret key. Make one: `openssl rand -hex 24`. Put it, and
the other settings below, in a `.env` file beside `docker-compose.yml`
(`chmod 600 .env`).

### With Docker

```sh
git clone https://github.com/bert-bae/coplan && cd coplan
echo "COPLAN_TOKEN=$(openssl rand -hex 24)" > .env && chmod 600 .env
docker compose up -d --build
```

State is in the `coplan-data` volume. It listens on `127.0.0.1:4321` only.

To skip the build, use the published image (amd64 and arm64, so a Raspberry Pi
works too): in `docker-compose.yml`, replace `build: .` with
`image: ghcr.io/bert-bae/coplan:latest`.

### Without Docker

Needs Node 24 or later and pnpm.

```sh
git clone https://github.com/bert-bae/coplan /opt/coplan && cd /opt/coplan
pnpm install            # builds dist/
echo 'COPLAN_TOKEN=<key>' | sudo tee /etc/coplan.env && sudo chmod 600 /etc/coplan.env
sudo cp deploy/coplan.service /etc/systemd/system/    # edit User and paths
sudo systemctl enable --now coplan
```

Or, to try it by hand:
`COPLAN_TOKEN=<key> COPLAN_PORT=4321 COPLAN_SELF_HOSTED=1 node dist/daemon/main.js`.

## 2. Pick an access method

The daemon stays on loopback. One of these reaches it, and is the only thing
exposed:

| Method | Reach | HTTPS | Browser signs in with | Best for |
| --- | --- | --- | --- | --- |
| [SSH tunnel](#ssh-tunnel) | machines with SSH to the server | not needed: nothing crosses the network in clear | key, or `coplan url` link | one or two of your own machines |
| [Tailscale Serve](#tailscale-serve) | devices on your tailnet | tailnet certificate | key or one-time code | a private home lab, phone included |
| [Caddy + domain](#caddy--a-domain) | the internet | Let's Encrypt | key or code, or Authelia sign-on | a server with a public IP and a domain |
| [Cloudflare Tunnel](#cloudflare-tunnel) | the internet, no open ports | Cloudflare | key or code, or Cloudflare Access sign-on | a home lab behind NAT |

If you are unsure, pick Tailscale Serve. Anything on the internet gets a
sign-in page anyone can find: keys are long and each wrong guess makes the
next wait longer, but a single sign-on proxy in front (Authelia, Cloudflare
Access) is safer.

### SSH tunnel

```
# ~/.ssh/config on the desktop and the laptop
Host homelab
  LocalForward 4321 127.0.0.1:4321
  ServerAliveInterval 30
```

Keep it open with `autossh -M 0 -f -N homelab`.

- **Agents:** `COPLAN_REMOTE=http://127.0.0.1:4321`.
- **Browser:** `coplan url` prints a signed-in link, or open
  `http://127.0.0.1:4321` and paste the key.

### Tailscale Serve

On the server (with Tailscale installed and logged in):

```sh
tailscale serve --bg 4321
```

It prints the address, `https://<server>.<tailnet>.ts.net`. Add it to `.env`:

```sh
COPLAN_PUBLIC_URL=https://<server>.<tailnet>.ts.net
```

and restart the daemon (`docker compose up -d`).

- **Agents:** `COPLAN_REMOTE=https://<server>.<tailnet>.ts.net`.
- **Browser:** open the address and paste the key. On a phone, run
  `coplan url --code` on any of your machines and type the code it prints:
  it works once, for five minutes.
- Only devices on your tailnet reach it: use Tailscale's access controls to
  narrow that. Tailscale Serve cannot send Coplan's proxy secret, so its
  identity headers are not used; the key is.

### Caddy + a domain

Point a DNS name (`coplan.example.com`) at the server, and let ports 80 and
443 reach it. Then in `.env`:

```sh
COPLAN_DOMAIN=coplan.example.com
COPLAN_PUBLIC_URL=https://coplan.example.com
```

```sh
docker compose --profile caddy up -d
```

Caddy gets and renews the certificate by itself (`deploy/Caddyfile`).

- **Agents:** `COPLAN_REMOTE=https://coplan.example.com`.
- **Browser:** open it and paste the key, or type a code from
  `coplan url --code`.
- **Single sign-on (optional).** With [Authelia](https://www.authelia.com/)
  (or another `forward_auth` provider), swap the block in `deploy/Caddyfile`
  for the Authelia one under it, and add to `.env`:

  ```sh
  COPLAN_TRUSTED_PROXY_HEADER=Remote-User
  COPLAN_PROXY_SECRET=<openssl rand -hex 24>
  ```

  The browser then signs in at Authelia and Coplan shows who you are in the
  session list. Requests that carry a key (agents, the CLI) skip Authelia
  and Coplan checks the key.

### Cloudflare Tunnel

No open ports: `cloudflared` dials out to Cloudflare.

1. In the Cloudflare dashboard (Zero Trust → Networks → Tunnels), create a
   tunnel and copy its token. Add a public hostname, `coplan.example.com`,
   with the service `http://coplan:4321`.
2. In `.env`:

   ```sh
   TUNNEL_TOKEN=<the tunnel's token>
   COPLAN_PUBLIC_URL=https://coplan.example.com
   ```

3. `docker compose --profile cloudflared up -d`.

- **Agents:** `COPLAN_REMOTE=https://coplan.example.com`.
- **Browser:** open it and paste the key, or type a code from
  `coplan url --code`.

**Single sign-on with Cloudflare Access (optional).** Access stops anyone
who has not signed in, before they reach Coplan. Agents cannot sign in to
Access, so they get a hostname of their own:

1. Add a second public hostname to the tunnel, `coplan-agents.example.com`,
   with the same service. Give it **no** Access application: Coplan's key
   guards it.
2. Create an Access application for `coplan.example.com` only, with a policy
   allowing your email.
3. Make a secret (`openssl rand -hex 24`) and add a request header Transform
   Rule (Rules → Transform Rules → Modify Request Header) that, **when the
   hostname equals `coplan.example.com`**, sets the static header
   `X-Coplan-Proxy-Secret` to it. Never let the rule match the agents'
   hostname: there, anyone could send the identity header and have the
   secret added to it.
4. In `.env`:

   ```sh
   COPLAN_PUBLIC_URL=https://coplan.example.com,https://coplan-agents.example.com
   COPLAN_TRUSTED_PROXY_HEADER=Cf-Access-Authenticated-User-Email
   COPLAN_PROXY_SECRET=<the secret>
   ```

- **Agents:** `COPLAN_REMOTE=https://coplan-agents.example.com`.
- **Browser:** `https://coplan.example.com` signs you in through Access.

## 3. Point the agent at it

Install the Coplan plugin on each client as usual (`./setup.sh`), then in
`~/.claude/settings.json`:

```json
{ "env": { "COPLAN_REMOTE": "https://coplan.example.com", "COPLAN_TOKEN": "<key>" } }
```

Hooks, the MCP server and the `coplan` CLI then call the server, and never
start a local daemon. `coplan status`, `coplan url` (a signed-in link) and
`coplan url --code` (a one-time code for another device) work from any
client. `coplan stop` and `coplan restart` refuse: do those on the server.

The key sits in plain text in that file, and in the relay's environment: use
this on machines you alone use. The relay hands it to `curl` through a
private temporary file, not the command line.

If the server cannot be reached, a new Claude Code session says so once as it
starts, and MCP tools return an error naming the server. If a client's plugin
build differs from the server's, the MCP tools append a notice: update both
together.

## 4. Check it

From any client:

```sh
coplan doctor --server https://coplan.example.com --key <key>
```

(Without the flags it uses `COPLAN_REMOTE` and `COPLAN_TOKEN`.) It checks that
the address uses HTTPS, that Coplan answers there, that the host name and the
browser's origin are accepted (`COPLAN_PUBLIC_URL`), that the key works, and,
with single sign-on on, that the proxy stops anyone who has not signed in.
Each failure says what to change.

## Server settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `COPLAN_TOKEN` | random each start | The key clients send. Set it, or clients cannot know it. A comma-separated list gives each machine its own: revoke or rotate one by editing the list and restarting. A one-time code from `coplan url --code` trades for the first. |
| `COPLAN_PORT` | random | Port to listen on. |
| `COPLAN_BIND` | `127.0.0.1` | Address to listen on. `0.0.0.0` only on a network you trust, or behind a proxy. |
| `COPLAN_PUBLIC_URL` | none | The address your browser and clients use, if it is not `http://127.0.0.1:<port>`. Comma-separated if there are several (a second hostname for agents, a tunnel on another local port): the first is the one links use. Each passes the Host and Origin checks; any other is refused. |
| `COPLAN_TRUSTED_PROXY_HEADER` | none | Single sign-on: the header the proxy puts the signed-in user in (`Remote-User`, `Cf-Access-Authenticated-User-Email`). Believed only on requests carrying the proxy secret, and only for the page and its API: agents always need a key. |
| `COPLAN_PROXY_SECRET` | none | The secret the proxy sends in `X-Coplan-Proxy-Secret`. At least 16 characters; the daemon refuses to start with the header set and no secret. |
| `COPLAN_SELF_HOSTED` | off | `1`: stay up when idle, and restart by restarting the service. |
| `CC_HARNESS_HOME` | `~/.claude/cc-harness` | Where state lives. |

The Docker setup also reads `COPLAN_DOMAIN` (Caddy) and `TUNNEL_TOKEN`
(Cloudflare Tunnel).

## Operating it

- **TLS.** Bound to `0.0.0.0` with a plain `http` public URL, the daemon logs
  a warning: put one of the access methods above in front, or keep it on
  loopback.
- **Signing out.** ⏻ at the foot of the session list forgets the key in that
  browser. To lock a device out, take its key out of `COPLAN_TOKEN` and
  restart.
- **Back up** the state folder (`CC_HARNESS_HOME`): every plan is in it.
  Docker: `docker run --rm -v coplan-data:/data -v "$PWD":/b busybox tar czf /b/coplan.tgz -C /data .`
  Without Docker: `tar czf coplan.tgz -C /var/lib/coplan .`. Restore by
  unpacking into an empty folder before starting.
- **Sessions that crash** never send their end hook. After 12 hours without
  word the dashboard shows them as *possibly stale* and stops counting what
  they wait on; delete them from the session list.
