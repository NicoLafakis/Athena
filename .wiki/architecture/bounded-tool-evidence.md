# Bounded tool evidence

When the file is known, use Read with an exact line range. To find an unknown
symbol or string, use scoped Grep to get a file and line, then Read that part.
Bash and PowerShell remain available when the job needs command behavior.

- **Read:** default 120 lines, at most 12 KiB of UTF-8 result bytes. A longer page
  supplies a 1-based next offset. When one line won't fit, continue at its reported
  Unicode-code-point column on that same line. A scan limit before the requested
  range is not EOF or a successful Read. Near that scan boundary, Read reports
  the limit instead of advertising a cursor that may be unworkable. A confirmed selection past EOF is
  empty and does not refresh edit evidence. Re-find the anchor if source changes.
- **Edit precondition:** Read displays and hashes bytes from the same opened
  version. It publishes the edit fingerprint and known-file marker only after
  verification and closure. Failed, canceled, or unstable reads do not replace
  prior valid registry state. Edit/Write still compare the digest to the current
  file. Recording a complete fingerprint still reads the entire file.
  A virtual file whose reported size disagrees with its stream stays readable
  but does not supply edit evidence.
- **Grep:** emits path and line for explicit files and directory/glob matches.
  Oversized ripgrep previews are marked incomplete; if one preview alone exceeds
  the byte limit, retain its file and line when those fit. Paths containing
  a line break are JSON-quoted. Grep ignores ambient ripgrep configuration to
  keep its record format stable; pass path, glob, or pattern exclusions explicitly. An oversized search keeps
  complete decoded UTF-8 records within 12 KiB and tells the caller to narrow the search. Athena
  drains remaining output without retaining it so command failure is not confused
  with a successful partial result.
- **Provider view:** Athena shortens a repeated, successful built-in Read/Grep
  result only when its authorized source, effective arguments and text match.
  The first full result stays in the same request. Only the provider request is
  shortened, not local session evidence or tool events. Permissions and hooks run
  for all attempts. IDs, record order and changed results remain intact.
- **Investigation:** within its existing observation size limit, follow bounded
  Read pages and verify the assembled text against the same source revision.
  An incomplete observation cannot be used as evidence.

## Offline Windows fixture

Historical pre-port baseline c5ca7ccf95fdafe0765952b67b0697ba28bf97b4; Windows, Node 24.18.0, bundled
ripgrep 15.0.0. Synthetic source: 2,500 lines with the anchor on line 1,000
(206,406 bytes); broad Grep source: 2,000 matching lines (196,000 bytes).
One cold and 20 warm repetitions. Same file and line evidence and same call
count for the compared targeted Read and Grep.

| Tool result | Base UTF-8 bytes | Candidate UTF-8 bytes |
|---|---:|---:|
| Default Read | 178,947 | 10,600 |
| Exact seven-line Read | 681 | 667 |
| Scoped exact Grep | 161 | 161 |
| Broad Grep | 30,041 | 12,209 |

Run the focused tests via pnpm exec vitest run tests/tools/read.test.ts
tests/tools/grep.test.ts tests/engine/tool-evidence.test.ts. Set
ATHENA_OFFLINE_BENCH=1 to print the same-capped-result ablation. The two duplicate
bodies used 8,068 bytes with projection off and 4,107 on. Four complete serialized
engine-to-mock requests used 28,456 and 20,532 bytes with matching parameters,
prefixes, tools and IDs. This does not measure provider tokens, cache billing,
real model-driven call counts or cross-platform performance.

[Approved test-first plan](../features/tool-evidence-efficiency/PLAN.md)
