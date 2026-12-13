import { describe, expect, it } from "vitest";
import { stripImageMetadata } from "../src/lib/image-clean.js";
import { sniffImageType } from "../src/lib/image-sniff.js";

// Tiny real images (4×3, made with sharp) carrying EXIF with a camera make, a text and a GPS latitude.
const FIXTURES = {
  jpeg: "/9j/4QEuRXhpZgAASUkqAAgAAAAJAA8BAgALAAAAlgAAABIBAwABAAAAAQAAABoBBQABAAAAegAAABsBBQABAAAAggAAACgBAwABAAAAAgAAABMCAwABAAAAAQAAAJiCAgAMAAAAigAAAGmHBAABAAAAogAAACWIBAABAAAA8AAAAAAAAAA4YwAA6AMAADhjAADoAwAAaG9tZS0zNi43NU4AUGhvbmVNYWtlcgAABgAAkAcABAAAADAyMTABkQcABAAAAAECAwAAoAcABAAAADAxMDABoAMAAQAAAP//AAACoAQAAQAAAAQAAAADoAQAAQAAAAMAAAAAAAAAAgABAAIAAgAAAE4AAAACAAUAAwAAAA4BAAAAAAAAJAAAAAEAAAAtAAAAAQAAAAAAAAABAAAA/9sAQwAGBAUGBQQGBgUGBwcGCAoQCgoJCQoUDg8MEBcUGBgXFBYWGh0lHxobIxwWFiAsICMmJykqKRkfLTAtKDAlKCko/9sAQwEHBwcKCAoTCgoTKBoWGigoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgo/8AAEQgAAwAEAwEiAAIRAQMRAf/EABUAAQEAAAAAAAAAAAAAAAAAAAAG/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/EABUBAQEAAAAAAAAAAAAAAAAAAAYH/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AgAB5YX//2Q==",
  png: "iVBORw0KGgoAAAANSUhEUgAAAAQAAAADCAIAAAA7ljmRAAABJmVYSWZJSSoACAAAAAkADwECAAsAAACWAAAAEgEDAAEAAAABAAAAGgEFAAEAAAB6AAAAGwEFAAEAAACCAAAAKAEDAAEAAAACAAAAEwIDAAEAAAABAAAAmIICAAwAAACKAAAAaYcEAAEAAACiAAAAJYgEAAEAAADwAAAAAAAAADhjAADoAwAAOGMAAOgDAABob21lLTM2Ljc1TgBQaG9uZU1ha2VyAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAABAAAAAOgBAABAAAAAwAAAAAAAAACAAEAAgACAAAATgAAAAIABQADAAAADgEAAAAAAAAkAAAAAQAAAC0AAAABAAAAAAAAAAEAAACK69W5AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEElEQVQImWM4IScHRww4OQD1xwwx6wqgCwAAAABJRU5ErkJggg==",
  webp: "UklGRoABAABXRUJQVlA4WAoAAAAIAAAAAwAAAgAAVlA4IC4AAACwAQCdASoEAAMAAUAmJaACdLoABDAAAP7x3I/4DdfFtMv/vYL/3YL/3YL/WwAARVhJRiwBAABFeGlmAABJSSoACAAAAAkADwECAAsAAACWAAAAEgEDAAEAAAABAAAAGgEFAAEAAAB6AAAAGwEFAAEAAACCAAAAKAEDAAEAAAACAAAAEwIDAAEAAAABAAAAmIICAAwAAACKAAAAaYcEAAEAAACiAAAAJYgEAAEAAADwAAAAAAAAADhjAADoAwAAOGMAAOgDAABob21lLTM2Ljc1TgBQaG9uZU1ha2VyAAAGAACQBwAEAAAAMDIxMAGRBwAEAAAAAQIDAACgBwAEAAAAMDEwMAGgAwABAAAA//8AAAKgBAABAAAABAAAAAOgBAABAAAAAwAAAAAAAAACAAEAAgACAAAATgAAAAIABQADAAAADgEAAAAAAAAkAAAAAQAAAC0AAAABAAAAAAAAAAEAAAA=",
};
const bytes = (k: keyof typeof FIXTURES) => new Uint8Array(Buffer.from(FIXTURES[k], "base64"));
const has = (b: Uint8Array, text: string) => Buffer.from(b).includes(text);

describe("photo metadata removal", () => {
  for (const k of ["jpeg", "png", "webp"] as const) {
    it(`removes EXIF/GPS from ${k} and keeps a valid image of the same type`, () => {
      const input = bytes(k);
      expect(has(input, "home-36.75N")).toBe(true);
      const type = sniffImageType(input)!;
      const out = stripImageMetadata(input, type)!;
      expect(out).not.toBeNull();
      expect(sniffImageType(out)).toBe(type);
      expect(has(out, "home-36.75N")).toBe(false);
      expect(has(out, "PhoneMaker")).toBe(false);
      expect(has(out, "Exif")).toBe(false);
      expect(out.length).toBeLessThan(input.length);
      // Running it again changes nothing.
      expect(Buffer.from(stripImageMetadata(out, type)!).equals(Buffer.from(out))).toBe(true);
    });
  }

  it("keeps the picture data and the structure markers", () => {
    const jpeg = stripImageMetadata(bytes("jpeg"), "image/jpeg")!;
    expect([jpeg[0], jpeg[1], jpeg.at(-2), jpeg.at(-1)]).toEqual([0xff, 0xd8, 0xff, 0xd9]);
    const png = stripImageMetadata(bytes("png"), "image/png")!;
    expect(has(png, "IHDR") && has(png, "IDAT") && has(png, "IEND")).toBe(true);
    const webp = stripImageMetadata(bytes("webp"), "image/webp")!;
    expect(Buffer.from(webp).readUInt32LE(4)).toBe(webp.length - 8); // RIFF size updated
    if (Buffer.from(webp).subarray(12, 16).toString("latin1") === "VP8X") expect(webp[20]! & 0x0c).toBe(0); // EXIF/XMP flags cleared
  });

  it("refuses broken files instead of publishing them as they are", () => {
    expect(stripImageMetadata(bytes("jpeg").subarray(0, 40), "image/jpeg")).toBeNull();
    expect(stripImageMetadata(bytes("png").subarray(0, 30), "image/png")).toBeNull();
    expect(stripImageMetadata(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), "image/png")).toBeNull();
  });
});
