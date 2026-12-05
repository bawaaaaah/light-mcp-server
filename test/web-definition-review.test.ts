import { expect } from "chai";
import { requestWithConfirmations, type ReviewOptions } from "../web/src/definition-review.js";

describe("definition review: confirmations belong to the plan they were given on", () => {
  const asked: ReviewOptions[] = [];
  const answering = (...versions: string[]) => async (options: ReviewOptions) => {
    asked.push(options);
    return { reviewVersion: versions.shift()! };
  };
  beforeEach(() => { asked.length = 0; });

  it("keeps the confirmations when the plan is the one the operator saw", async () => {
    const options = { modeMap: { A: "B" }, confirmCorrections: true };
    expect(await requestWithConfirmations(answering("v1"), options, { reviewVersion: "v1" })).to.deep.equal({ plan: { reviewVersion: "v1" }, options });
    expect(asked).to.have.length(1);
  });

  it("drops them, the mode mapping kept, when the plan came back for another scope", async () => {
    const reviewed = await requestWithConfirmations(answering("v2", "v3"), { modeMap: { A: "B" }, force: true, confirmShared: true }, { reviewVersion: "v1" });
    expect(reviewed).to.deep.equal({ plan: { reviewVersion: "v3" }, options: { modeMap: { A: "B" } } });
    expect(asked).to.deep.equal([{ modeMap: { A: "B" }, force: true, confirmShared: true }, { modeMap: { A: "B" } }]);
  });

  it("asks once when nothing is confirmed or no plan was seen", async () => {
    await requestWithConfirmations(answering("v2"), { modeMap: { A: "B" } }, { reviewVersion: "v1" });
    await requestWithConfirmations(answering("v2"), { confirmLosses: true });
    expect(asked).to.have.length(2);
  });

  it("stops when the request does", async () => {
    expect(await requestWithConfirmations(async () => undefined, { force: true }, { reviewVersion: "v1" })).to.equal(undefined);
  });
});
