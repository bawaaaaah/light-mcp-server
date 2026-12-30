import { expect } from "chai";
import { AuthService } from "../src/core/auth.js";
import { createOAuthIntegration } from "../src/core/oauth.js";

describe("deleting a user ends their OAuth grants", () => {
  it("revokes tokens and pending codes, and a user with the same id gets nothing of them", async () => {
    const auth = new AuthService("master-test-token");
    const { provider } = createOAuthIntegration(new URL("http://localhost:1"), auth);
    try {
      const client = await provider.clientsStore.registerClient({ client_id: "c1", redirect_uris: ["http://localhost/cb"] });
      const user = await auth.addUser({ name: "Guest operator", role: "regisseur", pin: "4821" });
      const approve = async () => {
        let approval = "";
        await provider.authorize(client, { codeChallenge: "x", redirectUri: "http://localhost/cb" }, { redirect: (_status: number, url: string) => { approval = url; } } as never);
        const requestId = new URL(approval, "http://localhost").searchParams.get("request_id")!;
        return new URL(provider.approve(requestId, user.id)!).searchParams.get("code")!;
      };
      const tokens = await provider.exchangeAuthorizationCode(client, await approve());
      const pendingCode = await approve();
      expect(auth.roleOf(tokens.access_token)?.id).to.equal("regisseur");
      await auth.deleteUser(user.id);
      const again = await auth.addUser({ name: "Guest operator", role: "admin", pin: "9173" });
      expect(again.id).to.equal(user.id);
      expect(auth.roleOf(tokens.access_token)).to.equal(undefined);
      for (const refused of [() => provider.exchangeRefreshToken(client, tokens.refresh_token!), () => provider.exchangeAuthorizationCode(client, pendingCode)]) {
        const error = await refused().then(() => undefined, (e: Error) => e);
        expect(error?.message).to.match(/Invalid/);
      }
      // an installation restore that puts someone else under the same id ends the grants too
      const next = await provider.exchangeAuthorizationCode(client, await approve());
      expect(auth.roleOf(next.access_token)?.id).to.equal("admin");
      const state = auth.installationState();
      state.users[0]!.name = "Someone else";
      auth.loadInstallationState(state, auth.installationToken());
      expect(auth.roleOf(next.access_token)).to.equal(undefined);
    } finally {
      provider.close();
    }
  });
});
