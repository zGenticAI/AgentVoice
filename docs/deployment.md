# Where to run it: your own PC, or a server

[Back to the README](../README.md)

AgentVoice is one service that you host yourself. It runs on your own PC (a Mac or a Linux computer), or on a Linux server you rent or own. The meeting bot itself runs at Recall.ai: it joins the meeting, and loads its page from your service over HTTPS. (For Teams meetings it can be a [bot of its own](teams-bot.md) instead, which runs beside the service and needs no public address.) So the difference between the two is how that page gets a public address, and where your coding session runs.

| | On your own PC | On a server |
| --- | --- | --- |
| **Best for** | One person, and trying it out | Meetings that matter, and an assistant that is there when your PC is off |
| **Public address** | A tunnel: the automatic one, or a permanent one | A domain name that points at the server, and a web server (Caddy or nginx) in front of the service. No tunnel |
| **Stays up** | While the PC is on, awake and online | All the time |
| **Your coding session** | On the PC, beside your work | On the server, so the work it answers from has to be there too |
| **Meeting records and keys** | On your PC only | On the server: whoever runs it for you could reach them |
| **What it costs more** | Nothing | The server, and a domain name |
| **Setup** | About a page: [below](#on-your-own-pc) | Longer, with some Linux administration: [below](#on-a-server) |

The coding session (Claude Code, Codex or OpenCode) has to run on the same computer as the service, whichever that is. Its link to the service is a socket and a token in the data folder that only your user on that computer can open, and it reads the meeting's record and the shared brief from there. Linking a session on your PC to a service on a server isn't supported.

This page installs from npm. From a clone, each `agentvoice <command> …` here is `npm run <command> -- …`, but for these: `agentvoice start` is `npm start`; `agentvoice service install` is `scripts/install-service.sh`; and for `agentvoice init`, `agentvoice setup` and `agentvoice service uninstall`, see the README's [From a clone](../README.md#from-a-clone) and [Linking your coding session](../README.md#linking-your-coding-session), and [Keeping it running](setup.md#keeping-it-running). There, `~/.agentvoice/.env` and `~/.agentvoice/data/` are `.env` and `data/` in the clone's folder. [Setting it up](setup.md) explains each step and setting further.

## On your own PC

You need Node.js 24 or later, and the accounts the [README](../README.md#what-you-need) lists. No port has to be opened on your router or firewall: a tunnel connects outwards.

### Set it up

1. **Install AgentVoice and make its folder:**
   ```bash
   npm install -g @zgentic/agentvoice
   agentvoice init
   ```
2. **Fill in `~/.agentvoice/.env`.** These have to be set:
   ```bash
   OWNER_NAME=Sam
   ANTHROPIC_API_KEY=...
   DEEPGRAM_API_KEY=...
   ELEVENLABS_API_KEY=...
   ELEVENLABS_VOICE_ID=...
   RECALL_API_KEY=...
   RECALL_REGION=us-east-1
   PUBLIC_URL=
   ```
   Then make `~/.agentvoice/profile.md` and `~/.agentvoice/data/brief.md` yours.
3. **Give it a public address,** one of these:
   - **To start with, the automatic tunnel.** Leave `PUBLIC_URL` empty, and run this once. The service then opens a free Cloudflare tunnel by itself each time it starts. It has no account and no promise that it stays up: read [its limits](setup.md#the-automatic-tunnel).
     ```bash
     agentvoice tunnel
     ```
   - **For meetings that matter, a permanent tunnel** with a domain name of yours, pointed at `http://127.0.0.1:8787`. Set `PUBLIC_URL` to its address, such as `https://assistant.example.com`. [Setting it up](setup.md), step 4, has the commands for Cloudflare Tunnel.
4. **Check the settings, and start the service:**
   ```bash
   agentvoice check
   agentvoice service install
   ```
   `agentvoice service install` keeps it running: it starts when you log in, and again if it stops. To run it in a terminal only while you need it, use `agentvoice start` instead.
5. **Send Alex into a meeting you host first:**
   ```bash
   agentvoice join "https://us06web.zoom.us/j/123456789?pwd=..."
   ```
6. **Link your coding session,** if you want Alex to ask it: see [Linking your coding session](../README.md#linking-your-coding-session).

### Keep it awake

A PC that sleeps, or loses its network for longer than a minute, drops Alex out of the meeting.
- **On a Mac,** keep it on power with the lid open, and turn off automatic sleep in System Settings for as long as the meeting lasts. `caffeinate -i -t 7200` in a terminal keeps it from sleeping by itself for two hours. It doesn't help once the lid is closed.
- **On Linux,** `systemd-inhibit --what=idle:sleep sleep 7200` does the same.
- **The network:** each meeting sends and receives sound, about 0.25 Mbit/s each way, and slides on top when Alex presents.

## On a server

These steps are for Ubuntu 24.04 with systemd, and were tried on it with a local test certificate, not with a public domain or in a real meeting: try it in a meeting you host first. Another Linux with systemd works the same way, with its own package commands. There is no Docker image.

### What you need

- **A Linux server** you can reach over SSH, with an administrator account (`sudo`). The service itself takes about 150 MB of memory, and little processor time. If your coding session runs there too, plan for that: Claude Code asks for 4 GB or more.
- **A domain name** for it, such as `assistant.example.com`, with a DNS record (A, and AAAA if the server has IPv6) that points at the server.
- **Ports 80 and 443** open to the internet, in the server's firewall and in your hosting provider's. Port 8787 stays closed.
- **The accounts** the [README](../README.md#what-you-need) lists. Choose a region near your Recall region where you can: what people hear from Alex goes through both.
- **Google Chrome on the server,** only for a [Teams bot of its own](teams-bot.md). It runs there without a window, which hasn't been tried in a real meeting yet.

### 1. Prepare the server, as the administrator

A user of its own keeps AgentVoice's keys and records apart from everything else on the server. `enable-linger` lets that user's service run while nobody is logged in, and from start-up. If you will use nginx in step 4, leave `caddy` out here, since both want ports 80 and 443:

```bash
sudo apt update && sudo apt install -y caddy curl git tmux
sudo adduser agentvoice
sudo loginctl enable-linger agentvoice
```

Let the firewall pass SSH and the web only:

```bash
sudo ufw allow OpenSSH
sudo ufw allow 80,443/tcp
sudo ufw enable
```

Then let yourself log in as `agentvoice` over SSH, with your key: put your public key in `/home/agentvoice/.ssh/authorized_keys`, owned by `agentvoice`, with the folder's mode 700 and the file's 600. From your PC, `ssh-copy-id agentvoice@assistant.example.com` does that where the server still allows passwords.

### 2. Install AgentVoice, as `agentvoice`

Log in with `ssh agentvoice@assistant.example.com`. Don't change to that user with `sudo` or `su`: its service manager needs a login of its own. Node.js 24 comes here with [nvm](https://github.com/nvm-sh/nvm), which needs no administrator:

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.42.0/install.sh | bash
source ~/.nvm/nvm.sh
nvm install 24
npm install -g @zgentic/agentvoice
agentvoice init
```

### 3. Fill in `~/.agentvoice/.env`

The same settings as on a PC, with the server's address:

```bash
OWNER_NAME=Sam
ANTHROPIC_API_KEY=...
DEEPGRAM_API_KEY=...
ELEVENLABS_API_KEY=...
ELEVENLABS_VOICE_ID=...
RECALL_API_KEY=...
RECALL_REGION=us-east-1
PUBLIC_URL=https://assistant.example.com
```

Leave `HOST` unset: the service then listens on the server itself only, and the web server is what the internet reaches. Don't run `agentvoice tunnel`: with `PUBLIC_URL` set, no tunnel is used. Then make `~/.agentvoice/profile.md` and `~/.agentvoice/data/brief.md` yours.

### 4. Put a web server in front, as the administrator

**With Caddy,** which gets the certificate and renews it by itself, and passes websockets as it is. Make this the whole of `/etc/caddy/Caddyfile`:

```
assistant.example.com {
	reverse_proxy 127.0.0.1:8787
}
```

```bash
sudo systemctl reload caddy
```

**With nginx instead,** say because the server has it already (if not, `sudo apt install -y nginx` first). If Caddy is installed too, stop it for good first: `sudo systemctl disable --now caddy`. Then put this in `/etc/nginx/sites-available/agentvoice`:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ''      close;
}
limit_req_zone $binary_remote_addr zone=agentvoice:1m rate=10r/s;

server {
    listen 80;
    listen [::]:80;
    server_name assistant.example.com;
    access_log off;

    location / {
        limit_req zone=agentvoice burst=100 nodelay;
        proxy_pass http://127.0.0.1:8787;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
```

Then turn it on, and have certbot add the certificate:

```bash
sudo ln -s /etc/nginx/sites-available/agentvoice /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d assistant.example.com
```

Keep access logs off for this address, in either: the bot page's address holds that meeting's key and token, which open its audio while the meeting is on.

### 5. Check it, and start it, as `agentvoice`

```bash
agentvoice check
agentvoice service install
```

Then open `https://assistant.example.com/health` from your PC: it has to show `{"ok":true}`. If it doesn't:

| What you see | Where to look |
| --- | --- |
| No answer at all | The DNS record, and ports 80 and 443 in both firewalls |
| A certificate warning, or "can't provide a secure connection" | The certificate isn't there yet: it needs the DNS record, and ports 80 and 443, to work first. With Caddy, `sudo journalctl -u caddy` says why, and `sudo systemctl restart caddy` tries again. With nginx, run the `certbot` command again: it says why, as does `/var/log/letsencrypt/letsencrypt.log` |
| 502 | The service isn't running: `tail -n 20 ~/.agentvoice/data/agent-voice.log`, and `systemctl --user status local.agent-voice` |
| "Failed to connect to bus" from `agentvoice service install` | You changed to the user with `sudo` or `su`: log in as `agentvoice` over SSH |

### 6. Send Alex into a meeting

Log in to the server as `agentvoice`, and run it there:

```bash
agentvoice join "https://us06web.zoom.us/j/123456789?pwd=..."
```

Or from your PC in one line (`bash -ic` loads nvm, which a command given to `ssh` doesn't):

```bash
ssh agentvoice@assistant.example.com "bash -ic 'agentvoice join \"https://us06web.zoom.us/j/123456789?pwd=...\"'"
```

### 7. Link a coding session there

Without one, Alex answers from the brief alone. To link one, install Claude Code (or Codex, or OpenCode) on the server as `agentvoice`, and set up its folder:

```bash
mkdir -p ~/agentvoice-session && cd ~/agentvoice-session && agentvoice setup claude-code
```

- **Logging in without a browser on the server:** start `claude`, press `c` to copy the login address, open it on your PC, and paste the code it shows back into the terminal.
- **Keep it open during the meeting.** Start it inside `tmux`, so that it goes on when your SSH connection drops: `tmux new -s alex`, and later `tmux attach -t alex`. The command to start Claude Code with is in [Your Claude Code session](claude-code.md).
- **What it can answer from** is what is on the server. Clone the projects it should know there, and name them in `profile.md`. Give it only what Alex may need, with keys that can read and not write.

### Looking after it

- **Updates:** `npm install -g @zgentic/agentvoice@latest`, then `agentvoice service install` again, as `agentvoice` and between meetings. If you linked a coding session, also run `agentvoice setup claude-code` again in `~/agentvoice-session`, then end the session in `tmux` and start it again: one left open keeps the old version ([Upgrading](../README.md#upgrading)). Keep the server's own packages up to date too (`unattended-upgrades` does it by itself).
- **Access:** let people log in over SSH with keys only. Anyone who can become `agentvoice` or the administrator can read your keys, and the transcripts and minutes in `~/.agentvoice/data/`.
- **Backups:** if your hosting provider makes them, they hold transcripts and minutes for as long as it keeps them, also after `TRANSCRIPT_RETENTION_DAYS` or "please leave" has deleted them on the server.
- **Data protection:** where the GDPR applies, your hosting provider is one of your processors: check that you have a data processing agreement with it, and which country the server is in ([Responsible use](../README.md#responsible-use-consent-and-the-law)).

### A server with no domain, or closed to the internet

A server in your office or behind a firewall that lets nothing in works like a PC: leave out Caddy or nginx and the ports, and use a tunnel, [as above](#set-it-up).

## Moving from your PC to a server

1. Do steps 1 and 2 above on the server.
2. Stop the service on your PC while no meeting is on: `agentvoice service uninstall`, or Ctrl-C where it runs. Your folder stays.
3. Copy your AgentVoice folder, from your PC. What belongs to the running service on the PC stays behind:
   ```bash
   rsync -a --exclude data/control.sock --exclude data/tunnel --exclude data/pending-bots.json ~/.agentvoice/ agentvoice@assistant.example.com:.agentvoice/
   ```
4. On the server, set `PUBLIC_URL` in `~/.agentvoice/.env` to the server's address. Check any setting that names a path (`PROFILE_FILE`, `AGENT_PAGE_FILE`, `CONTROL_SOCKET`), and the folders `profile.md` names.
5. Go on from step 4 above.

The other way round is the same, with a tunnel on the PC. Copy your prepared slide decks again after you prepare new ones on the PC: they are in `~/.agentvoice/data/decks/`, and Alex can only present those that are on the computer its service runs on.
