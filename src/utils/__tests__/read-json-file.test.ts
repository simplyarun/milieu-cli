import { describe, expect, it, vi } from "vitest";
import { readJsonFile } from "../read-json-file.js";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("node:fs/promises", () => ({ open }));

describe("bounded JSON reader", () => {
  it.each([1, 3])("rejects a size change between stat and read (%i bytes)", async bytesRead => {
    const file = {
      stat: vi.fn().mockResolvedValue({ size: 2, isFile: () => true }),
      read: vi.fn().mockResolvedValueOnce({ bytesRead }).mockResolvedValue({ bytesRead: 0 }),
      close: vi.fn().mockResolvedValue(undefined),
    };
    open.mockResolvedValueOnce(file);
    await expect(readJsonFile("report.json", 1024)).rejects.toThrow("changed during read");
    expect(file.close).toHaveBeenCalledOnce();
  });
});
