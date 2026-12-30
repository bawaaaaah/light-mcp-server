import { expect } from "chai";
import { readFileSync } from "node:fs";
import { NGINX_LOCATIONS, nginxServer } from "../src/core/proxy-examples.js";

/** The nginx example has one source: the remote-access page quotes it (comments aside, which are translated there), the Connect page wraps it (T57). */
describe("nginx example, one source for the README and the Connect page", () => {
  it("is quoted by the remote-access page, whose comments are in English", () => {
    const code = (text: string): string => text.split("\n").map((line) => line.replace(/\s*#.*$/, "")).filter((line) => line.trim() !== "").join("\n");
    const page = readFileSync(new URL("../docs/remote-access.md", import.meta.url), "utf8");
    const block = /```nginx\n([\s\S]*?)\n```/.exec(page)?.[1] ?? "";
    expect(code(block)).to.equal(code(NGINX_LOCATIONS));
  });

  it("keeps the download links out of nginx's logs: no access log, only critical errors, no temporary file", () => {
    const download = NGINX_LOCATIONS.slice(NGINX_LOCATIONS.indexOf("location /api/plugins/light/public/download/ {"));
    const block = download.slice(0, download.indexOf("\n}") + 2);
    expect(block).to.contain("access_log off;");
    expect(block).to.match(/\n {2}error_log \S+ crit;/);
    expect(block).to.contain("proxy_buffering off;");
    expect(block).to.contain("proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;");
  });

  it("wraps both locations in a server block for the Connect page", () => {
    const server = nginxServer("lumiere.example.com");
    expect(server).to.contain("  server_name lumiere.example.com;");
    expect(server).to.contain("  location / {");
    expect(server).to.contain("  location /api/plugins/light/public/download/ {");
    expect(server.endsWith("\n}")).to.equal(true);
  });
});
