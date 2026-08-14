import { describe, expect, it } from "vitest";
import { createFakeTranscriber } from "./index.js";

describe("createFakeTranscriber", () => {
  it("returns a deterministic transcript and duration by default", async () => {
    const transcriber = createFakeTranscriber();
    const result = await transcriber.transcribe(Buffer.from("x"), "audio/ogg");
    expect(result).toEqual({
      text: "this is a fake transcribed voice note",
      durationSeconds: 3,
    });
  });

  it("honours custom text and durationSeconds", async () => {
    const transcriber = createFakeTranscriber({
      text: "custom transcript",
      durationSeconds: 42,
    });
    const result = await transcriber.transcribe(Buffer.from("x"), "audio/ogg");
    expect(result).toEqual({ text: "custom transcript", durationSeconds: 42 });
  });

  it("returns null when failing: true, making the failure path testable", async () => {
    const transcriber = createFakeTranscriber({ failing: true });
    const result = await transcriber.transcribe(Buffer.from("x"), "audio/ogg");
    expect(result).toBeNull();
  });
});
