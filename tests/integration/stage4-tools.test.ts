/**
 * Stage 4 (host) integration tests: the exported `CanvasOp` schema is compact
 * (`op.enum` + one-line field notes) while runtime validation keeps the exact
 * INVALID_OP contract.
 *
 * Baseline before slimming: canvas_patch 11,595 B, canvas_propose 11,151 B,
 * combined 22,749 B (the 22-branch `oneOf` alone was ~10.7 KB per tool).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  AGENT_OP_BY_NAME,
  AGENT_OP_FIELD_NOTES,
  AGENT_OP_NAMES,
  AGENT_OPS_ITEMS_SCHEMA,
  validateAgentOps,
} from '../../packages/host/src/op-specs';

import { createFakeHost, makeTempWorkspace, type FakeHost } from './host-helpers';

const BASELINE_COMBINED = 22_749;
const TARGET_COMBINED = 9_100;

const ALL_OPS = [
  'add_node',
  'update_node',
  'remove_node',
  'update_node_body',
  'replace_node_lines',
  'add_edge',
  'update_edge',
  'remove_edge',
  'set_board_title',
  'set_paused',
  'add_group',
  'update_group',
  'remove_group',
  'set_node_layout',
  'add_sticky',
  'update_sticky',
  'remove_sticky',
  'attach_artifact',
  'detach_artifact',
  'pin_artifact',
  'append_directive',
  'gate_decision',
];

let ws: { root: string; canonicalRoot: string; cleanup: () => Promise<void> };
let host: FakeHost;

beforeEach(async () => {
  ws = await makeTempWorkspace();
  host = await createFakeHost({ root: ws.root });
});

afterEach(async () => {
  await host.dispose();
  await ws.cleanup();
});

function patchParameters(): any {
  return host.tools.get('canvas_patch').parameters;
}

function proposeParameters(): any {
  return host.tools.get('canvas_propose').parameters;
}

describe('Stage 4: compact CanvasOp schema', () => {
  it('keeps the combined patch/propose parameter schema within the slim budget', () => {
    const patch = patchParameters();
    const propose = proposeParameters();
    const combined = JSON.stringify([patch, propose]).length;

    // Hard target from the Stage 4 brief (>=60% smaller than the 22,749 B baseline).
    expect(combined).toBeLessThanOrEqual(TARGET_COMBINED);
    expect(combined).toBeLessThan(BASELINE_COMBINED * 0.4);
    // The ops items schema alone used to be ~10.7 KB per tool.
    expect(JSON.stringify(patch.properties.ops.items).length).toBeLessThan(2_000);
    // Everything else about the two tools is still declared as before.
    expect(Object.keys(patch.properties).sort()).toEqual([
      'auto_layout',
      'base_rev',
      'board_id',
      'ops',
      'ticket_id',
    ]);
    expect(Object.keys(propose.properties).sort()).toEqual([
      'base_rev',
      'board_id',
      'ops',
      'reason',
      'requested_scope',
    ]);
    expect(patch.required).toEqual(['ops']);
    expect(propose.required).toEqual(['reason', 'ops']);
  });

  it('lists all 22 op names in op.enum and documents each op fields in the description', () => {
    const items = patchParameters().properties.ops.items;
    expect(items.type).toBe('object');
    expect(items.required).toEqual(['op']);
    expect(items.additionalProperties).toBe(true);
    expect(items.oneOf).toBeUndefined();
    expect(items.properties.op.type).toBe('string');
    expect(items.properties.op.enum).toEqual(ALL_OPS);
    expect([...items.properties.op.enum].sort()).toEqual([...AGENT_OP_NAMES].sort());

    const notes = String(items.description);
    for (const op of ALL_OPS) expect(notes, op).toContain(`${op}(`);
    // Spot-check the compact notation for representative ops.
    expect(notes).toContain('add_node(node,layout?)');
    expect(notes).toContain('update_node(node_id,patch)');
    expect(notes).toContain('remove_node(node_id,delete_file?)');
    expect(notes).toContain('replace_node_lines(node_id,start_line,end_line,content)');
    expect(notes).toContain('add_edge(edge{from,to,');
    expect(notes).toContain('attach_artifact(node_id,output{path,');
    expect(notes).toContain('append_directive(node_id,text)');
    // Documented for the model but not validated by the host (core handles it).
    expect(notes).toContain('reopen_loop_back?');
    expect(notes).toContain('(仅reject,默认true)');
    // Hand-off fields stay discoverable.
    expect(notes).toContain('blocker_reason/next_action');
  });

  it('keeps the field notes in sync with the real op specs', () => {
    expect(AGENT_OP_NAMES).toEqual(ALL_OPS);
    expect(AGENT_OP_BY_NAME.size).toBe(22);
    for (const spec of AGENT_OP_BY_NAME.values()) {
      const notes = AGENT_OP_FIELD_NOTES[spec.name];
      expect(typeof notes, spec.name).toBe('string');
      // Every required field (top-level and nested leaves) must be documented.
      for (const field of spec.expectedFields) {
        const leaf = field.split('.').pop() ?? field;
        expect(notes, `${spec.name}.${field}`).toContain(leaf);
      }
      // Optional fields carried by fieldHints must be documented too.
      for (const label of Object.keys(spec.fieldHints)) {
        const leaf = label.split('.').pop() ?? label;
        expect(notes, `${spec.name}.${label}`).toContain(leaf);
      }
      // The table entry is the exact text exposed in the schema description.
      expect(String(AGENT_OPS_ITEMS_SCHEMA.description)).toContain(`${spec.name}(${notes})`);
    }
  });

  it('shares one ops.items schema instance between canvas_patch and canvas_propose', () => {
    const patchItems = patchParameters().properties.ops.items;
    const proposeItems = proposeParameters().properties.ops.items;
    expect(patchItems).toBe(proposeItems);
    expect(patchItems).toBe(AGENT_OPS_ITEMS_SCHEMA);
    expect(JSON.stringify(patchItems)).toBe(JSON.stringify(proposeItems));
    expect(String(proposeItems.description)).toContain('canvas_patch 与 canvas_propose 完全相同');
  });

  it('never exposes oneOf or human-only ops to the model', () => {
    const allText = JSON.stringify(
      [...host.tools.entries()].map(([name, definition]) => ({
        name,
        description: definition.description,
        parameters: definition.parameters,
      })),
    );
    expect(allText).not.toContain('"oneOf"');
    expect(allText).not.toContain('set_frozen');
  });

  it('keeps runtime validation identical while accepting the new gate field', () => {
    const bad = validateAgentOps([{ op: 'add_node' }]);
    expect(bad?.kind).toBe('INVALID_OP');
    if (bad?.kind === 'INVALID_OP') {
      expect(bad.error.code).toBe('INVALID_OP');
      expect(bad.error.message).toContain('操作 #1（add_node）结构不合法');
      const details = bad.error.details as Record<string, any>;
      expect(details.op_index).toBe(0);
      expect(details.op).toBe('add_node');
      expect(details.expected_fields).toEqual(['node']);
      expect(typeof details.field_hints.node).toBe('string');
      expect(typeof details.hint).toBe('string');
      expect(details.hint).toContain('add_node');
    }

    const nested = validateAgentOps([{ op: 'add_edge', edge: { from: 'a' } }]);
    expect(nested?.kind).toBe('INVALID_OP');
    if (nested?.kind === 'INVALID_OP') {
      expect((nested.error.details as Record<string, any>).expected_fields).toEqual(
        expect.arrayContaining(['edge', 'edge.from', 'edge.to']),
      );
    }

    expect(validateAgentOps([{ op: 'gate_decision', node_id: 'g', decision: 'reject' }])).toBeNull();
    expect(
      validateAgentOps([{ op: 'gate_decision', node_id: 'g', decision: 'reject', reopen_loop_back: false }]),
    ).toBeNull();
    // Non-agent core ops are left to the store.
    expect(validateAgentOps([{ op: 'relink_source', node_id: 'n', source: 'a.md' }])).toBeNull();
    expect(validateAgentOps([[]])?.kind).toBe('INVALID_OPS');
  });
});