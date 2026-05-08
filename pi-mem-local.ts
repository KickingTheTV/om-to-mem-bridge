/**
 * Local-validation shim for the patched pi-mem extension.
 *
 * Until the pi-mem (pi-agent-memory) patches in U1 ship to npm, point Pi at
 * the local fork's extension entry point. Symlink this file into
 * ~/.pi/agent/extensions/pi-mem-local.ts (and disable the npm-installed
 * pi-mem with `PI_MEM_DISABLED=1` if both are present) so the
 * capture/injection-control changes load without a package release.
 *
 * After pi-mem ships the U1 patches upstream and is npm-installed, delete
 * this file or replace it with `pi install npm:pi-agent-memory` and remove
 * the env-var disable.
 */

export { default } from "/Users/bryanlee/Development/pi-memory-integration/pi-mem/pi-agent/extensions/pi-mem.ts";
