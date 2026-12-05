import { expect } from "chai";
import { AuthService } from "../src/core/auth.js";
import { ConfigStore } from "../src/core/config-store.js";

const required = ["show:write", "commands:dmx", "dashboards:view"] as const;

describe("passive authorization for a physical audition", () => {
  it("identifies each named bearer independently of transport, and never returns a credential", async () => {
    const auth = new AuthService("master");
    const user = await auth.addUser({ name: "Operator", role: "regisseur" });
    const first = auth.openSession(user.id).token;
    const second = auth.openSession(user.id).token;
    const snapshot = auth.auditionSession(first, undefined, required)!;
    expect(snapshot).to.have.all.keys("id", "authorizationRevision");
    expect(snapshot.id).to.be.a("string").and.not.equal(first);
    expect(auth.roleOf(snapshot.id)).to.equal(undefined);
    expect(auth.auditionSession(first, "connection-a", required)).to.deep.equal(snapshot);
    expect(auth.auditionSession(second, "connection-a", required)?.id).not.to.equal(snapshot.id);
    expect(auth.auditionSession(first, undefined, ["auth:admin"])).to.equal(undefined);
  });

  it("sees a revoke and regrant between frames, including a user changing roles", async () => {
    const auth = new AuthService("master");
    const role = await auth.addRole({ name: "Test", rights: [...required] });
    const user = await auth.addUser({ name: "Operator", role: role.id });
    const token = auth.openSession(user.id).token;
    const read = () => auth.auditionSession(token, undefined, required);
    const original = read()!;
    const removed = auth.updateRole(role.id, { rights: ["dashboards:view"] });
    expect(read()).to.equal(undefined);
    const restored = auth.updateRole(role.id, { rights: [...required] });
    const next = read()!;
    expect(next.id).to.equal(original.id);
    expect(next.authorizationRevision).to.be.greaterThan(original.authorizationRevision);
    await Promise.all([removed, restored]);
    await auth.updateUser(user.id, { role: "lecture" });
    expect(read()).to.equal(undefined);
    await auth.updateUser(user.id, { role: role.id });
    expect(read()!.authorizationRevision).to.be.greaterThan(next.authorizationRevision);
  });

  it("invalidates earlier consent after logout and after an installation restores the same bearer", async () => {
    const auth = new AuthService("master");
    const user = await auth.addUser({ name: "Operator", role: "regisseur" });
    const token = auth.openSession(user.id).token;
    const state = auth.installationState();
    const sessions = auth.installationSessionSnapshot();
    const read = () => auth.auditionSession(token, undefined, required);
    const original = read()!;
    expect(JSON.stringify(sessions)).not.to.include(original.id);
    auth.logout(token);
    expect(read()).to.equal(undefined);
    auth.loadInstallationState(state, "master", sessions);
    expect(read()!.id).not.to.equal(original.id);
    expect(read()!.authorizationRevision).to.be.greaterThan(original.authorizationRevision);
    const revision = read()!.authorizationRevision;
    auth.loadInstallationState(state, "master");
    expect(read()!.authorizationRevision).to.be.greaterThan(revision);
  });

  it("does not renew or write sessions at frame time and cannot revive an observed expiration", async () => {
    let now = 0;
    let writes = 0;
    const store = new ConfigStore({ filePath: "unused" });
    store.setAuthState = async () => {};
    store.setAuthSessions = async () => { writes++; };
    const auth = new AuthService("master", store, () => now);
    const user = await auth.addUser({ name: "Operator", role: "regisseur" });
    const idle = auth.openSession(user.id).token;
    const used = auth.openSession(user.id).token;
    const original = auth.auditionSession(idle, undefined, required)!;
    const other = auth.auditionSession(used, undefined, required)!;
    const expiresAt = auth.installationSessionSnapshot()[0].expiresAt;
    const initialWrites = writes;
    now = expiresAt - 2000;
    for (let i = 0; i < 44; i++, now += 23) {
      expect(auth.auditionSession(idle, undefined, required)).to.deep.equal(original);
    }
    expect(writes).to.equal(initialWrites);
    expect(auth.roleOf(used)?.id).to.equal("regisseur");
    expect(auth.auditionSession(used, undefined, required)).to.deep.equal(other);
    expect(writes).to.equal(initialWrites + 1);
    now = expiresAt;
    expect(auth.auditionSession(idle, undefined, required)).to.equal(undefined);
    expect(auth.auditionSession(used, undefined, required)).to.deep.equal(other);
    now--;
    expect(auth.roleOf(idle)).to.equal(undefined);
    expect(writes).to.equal(initialWrites + 1);
  });

  it("binds the shared master to a trusted WS connection and invalidates rotation, restoration and logout", async () => {
    const auth = new AuthService("master");
    const read = (token: string, connection?: string) => auth.auditionSession(token, connection, required);
    const original = read("master", "first")!;
    expect(read("master")).to.equal(undefined);
    expect(read("master", "first")).to.deep.equal(original);
    expect(read("master", "second")!.id).not.to.equal(original.id);
    expect(auth.isValidCredential(original.id)).to.equal(false);
    await auth.renewMasterToken();
    expect(read("master", "first")).to.equal(undefined);
    const rotated = read(auth.installationToken(), "first")!;
    expect(rotated.id).not.to.equal(original.id);
    expect(rotated.authorizationRevision).to.be.greaterThan(original.authorizationRevision);
    auth.loadInstallationState(auth.installationState(), "master");
    const restored = read("master", "first")!;
    expect(restored.id).not.to.equal(original.id);
    expect(restored.authorizationRevision).to.be.greaterThan(rotated.authorizationRevision);
    auth.logout("master");
    expect(read("master", "first")!.authorizationRevision).to.be.greaterThan(restored.authorizationRevision);
    auth.setTokenResolver(() => ({}));
    expect(auth.roleOf("oauth-grant")?.id).to.equal("admin");
    expect(read("oauth-grant", "first")).to.equal(undefined);
    expect(auth.auditionSession(undefined, "first", required)).to.equal(undefined);
  });
});
