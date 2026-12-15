# Remote access (reverse proxy)

To reach the server from outside the local network (claude.ai, a phone, a remote stage manager), publish it behind an **HTTPS reverse proxy** on your own domain, as for wing-mcp-server. In `data/machine/config.json`:

```json
{ "server": { "publicUrl": "https://lumiere.example.com", "trustProxy": 1, "host": "127.0.0.1", "port": 8790 } }
```

- `publicUrl`: the public address. Share links reuse it, its origin may open the WebSocket, and OAuth (claude.ai) and security keys are enabled on it.
- `trustProxy`: the number of proxies in front of the server (`1` for Caddy or nginx). Without it every request arrives with the proxy's address, so the login-attempt limit would be shared by everyone and a single attacker could lock everybody out. Use a number, never "all": otherwise a client could invent its address. With a number, the server trusts the first intermediary whatever it is: if the port stays reachable without going through the proxy (`host` set to `0.0.0.0`), a device on the network can announce a false address. In that case give the proxy's addresses instead (`"trustProxy": ["127.0.0.1"]`, CIDR networks such as `"10.0.0.0/8"` are accepted): only a request coming from one of them may name its client. The attempt limit and the binding of a download link to its reader rely on this address.
- `host`: `127.0.0.1` when the proxy runs on the same machine (only the proxy then reaches the server); `0.0.0.0` to keep the local network too (tablets).
- Restart the server after the change.

With Caddy (automatic certificate):

```
lumiere.example.com {
  reverse_proxy 127.0.0.1:8790
}
```

With nginx, keep the `Upgrade` headers (the interface's WebSocket), forward the client address (`X-Forwarded-For`, read thanks to `trustProxy`), turn buffering off (MCP streams its replies) and accept large uploads (`.lightshow` backups, QLC+ workspaces):

```nginx
location / {
  proxy_pass http://127.0.0.1:8790;   # or the address of the machine on the local network
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_buffering off;
  proxy_read_timeout 1h;
  client_max_body_size 64m;
}

# Download links of the interface: the path carries a short token that must end up in no log
location /api/plugins/light/public/download/ {
  access_log off;
  # an error (server stopped...) would write the full address: only severe errors here (adapt the path)
  error_log /var/log/nginx/error.log crit;
  proxy_pass http://127.0.0.1:8790;
  proxy_http_version 1.1;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_set_header X-Forwarded-Proto $scheme;
  # no temporary file: its warning would write the full address into the error log
  proxy_buffering off;
}
```

The download links never go through a log of the server itself. Another link in the chain (proxy, CDN, application firewall) that logs full addresses would write them there: turn off logging for this path there too. In nginx the error log also writes the full address when the server does not answer: the block above keeps only severe errors (`crit`) for this path. Adapt the file path to your usual error log. This block is the same as the one on the **AI connection** page of the interface (`src/core/proxy-examples.ts`).

Once exposed on the Internet:

- The **token** gives control of all the lights: keep it secret. To change it, remove `server.authToken` from the file and restart.
- Prefer **security keys** to PINs and passwords for anyone coming in over the Internet: a key cannot be guessed.
- **PIN** and **password** attempts are limited to 5 wrong ones per minute and per address (the client's, with `trustProxy`): still prefer a password, or a PIN of 8 digits.
- A **share link** (Settings, user + PIN) lets whoever has it in with that role. Changing the PIN cancels the link.
- **Security keys** are tied to the address: a key registered through `localhost` does not work through the public address, and the other way round. Register the key from the address where it will be used.
- A tunnel (`npx tunnelmole 8790`, ngrok, Cloudflare Tunnel) will do in a pinch, but its address often changes: remember to update `publicUrl` (and the keys have to be redone).

## claude.ai

claude.ai (web) only accepts **OAuth** connectors, which the server offers as soon as `server.publicUrl` is set (HTTPS address). Settings → Connectors → Add custom connector, with the address `https://<your-domain>/mcp`, then authorise on the page that opens, with a **security key** (YubiKey, passkey) or the token. claude.ai receives its own tokens, valid on `/mcp` only, with the rights of whoever authorised it; they can be revoked from the **AI connection** page ([docs/ui/connect.md](ui/connect.md)).
