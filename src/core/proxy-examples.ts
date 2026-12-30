/**
 * The nginx example, written once: the remote-access page (docs/remote-access.md) quotes `NGINX_LOCATIONS` word for word (a test checks it) and the
 * Connect page shows it inside a `server` block. Pure text, no I/O, so the web interface imports it (T43).
 */

/** The two `location` blocks: everything, then the download links (T57), whose path carries a short token. */
export const NGINX_LOCATIONS = [
  "location / {",
  "  proxy_pass http://127.0.0.1:8790;   # ou l'adresse du Mac de régie sur le réseau local",
  "  proxy_http_version 1.1;",
  "  proxy_set_header Host $host;",
  "  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
  "  proxy_set_header X-Forwarded-Proto $scheme;",
  "  proxy_set_header Upgrade $http_upgrade;",
  '  proxy_set_header Connection "upgrade";',
  "  proxy_buffering off;",
  "  proxy_read_timeout 1h;",
  "  client_max_body_size 64m;",
  "}",
  "",
  "# Liens de téléchargement de l’interface : le chemin porte un jeton court, qui ne doit finir dans aucun journal",
  "location /api/plugins/light/public/download/ {",
  "  access_log off;",
  "  # une erreur (serveur arrêté…) écrirait l’adresse complète : seulement les erreurs graves ici (chemin à adapter)",
  "  error_log /var/log/nginx/error.log crit;",
  "  proxy_pass http://127.0.0.1:8790;",
  "  proxy_http_version 1.1;",
  "  proxy_set_header Host $host;",
  "  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;",
  "  proxy_set_header X-Forwarded-Proto $scheme;",
  "  # pas de fichier temporaire : son avertissement écrirait l’adresse complète dans le journal d’erreurs",
  "  proxy_buffering off;",
  "}",
].join("\n");

/** A whole `server` block for `serverName`, with the locations above. */
export function nginxServer(serverName: string): string {
  return [
    "server {",
    "  listen 443 ssl;",
    `  server_name ${serverName};`,
    "  # ssl_certificate … ; ssl_certificate_key … ;",
    ...NGINX_LOCATIONS.split("\n").map((line) => (line ? `  ${line}` : "")),
    "}",
  ].join("\n");
}
