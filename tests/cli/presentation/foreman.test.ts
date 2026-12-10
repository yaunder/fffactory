import { describe, expect, test } from "bun:test";
import { foremanLines } from "../../../src/cli/presentation/foreman";
import type { HostKey } from "../../../src/domain/instance";
import type { ForemanStatus } from "../../../src/domain/status";

const KEY = "builder-1" as HostKey;
const B2 = "builder-2" as HostKey;

function foreman(fields: Partial<ForemanStatus>): ForemanStatus {
  return {
    key: KEY,
    hostname: "example-builder-1",
    state: "inspected",
    service: "active",
    reason: null,
    targets: [],
    ...fields,
  };
}

describe("status's foreman lines (status §Foreman)", () => {
  test("its host, its service and how many workers it reads", () => {
    const targets = [
      { key: KEY, state: "readable" as const },
      { key: B2, state: "readable" as const },
    ];
    expect(foremanLines(foreman({ targets }))).toEqual([
      "Foreman: builder-1 · service active · reads 2/2 workers",
    ]);
  });

  test("each target it cannot read, unknown with why", () => {
    const targets = [
      { key: KEY, state: "readable" as const },
      { key: B2, state: "unknown" as const, reason: "Paseo could not be reached" },
    ];
    expect(foremanLines(foreman({ service: "failed", targets }))).toEqual([
      "Foreman: builder-1 · service failed · reads 1/2 workers",
      "  builder-2: unknown (Paseo could not be reached)",
    ]);
  });

  test("a configuration not read: its targets unknown, with why", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "inactive", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service inactive · reads unknown (/etc/fffactory/foreman.json is missing)",
    ]);
  });

  test("an inspected service systemd reports unknown is not a foreman not inspected", () => {
    const reason = "/etc/fffactory/foreman.json is missing";
    expect(foremanLines(foreman({ service: "unknown", reason, targets: null }))).toEqual([
      "Foreman: builder-1 · service unknown · reads unknown (/etc/fffactory/foreman.json is missing)",
    ]);
  });

  test("a foreman not inspected is unknown, with why", () => {
    const reason = "its host is stopped";
    expect(
      foremanLines(foreman({ state: "unknown", service: "unknown", reason, targets: null })),
    ).toEqual(["Foreman: builder-1 · unknown (its host is stopped)"]);
  });

  test("none placed", () => {
    expect(foremanLines(null)).toEqual(["Foreman: none placed"]);
  });
});
