import { expect } from "chai";
import { launchMessages, launchNotes } from "../web/src/launch-messages.js";

const texts = { skipped: "Sub-look {id} skipped: {reason}" } as Parameters<typeof launchNotes>[1];

describe("launch messages: what the lists already say is not said twice", () => {
  const result = { warnings: ["conflict between two parents"], notes: ["does not light on its own"], subLooks: { skipped: [{ id: "s", reason: "gone" }] } };

  it("the lists read the notes and the skipped sub-looks, never the conflicts", () => {
    expect(launchNotes(result, texts)).to.deep.equal(["does not light on its own", "Sub-look s skipped: gone"]);
  });
  it("the editor reads everything", () => {
    expect(launchMessages(result, texts)).to.deep.equal(["conflict between two parents", "does not light on its own", "Sub-look s skipped: gone"]);
  });
  it("says nothing of a quiet launch", () => {
    expect(launchNotes({}, texts)).to.deep.equal([]);
  });
});
