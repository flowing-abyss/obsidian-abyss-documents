#!/usr/bin/env node
// Extract one task's full text from an implementation plan into a file the
// implementer reads in one call, so the task text never has to be pasted
// through the controller's context. Prepends the plan's goal and Global Constraints
// section (from the plan header) so project-wide requirements — and any
// optional requirement sections a custom skill added to this task's own
// block — reach the implementer in the same file as the task text, instead
// of depending on the controller to restate them by hand.
//
// Usage: node task-brief.mjs PLAN_FILE TASK_NUMBER [OUTFILE]
// Default OUTFILE: <repo-root>/.superpowers/sdd/<plan-basename>/task-<N>-brief.md
// (per plan and per worktree; concurrent runs of the SAME plan in the same
// working tree share it).
//
// Ported from the original bash+awk script to run identically on Windows,
// macOS, and Linux — same usage, same output file format and content, same
// stdout/exit-code contract.

import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CliError, resolveWorkspace } from './sdd-workspace.mjs';

const TASK_HEADING = /^(#+)[ \t]+Task[ \t]+(\d[\w-]*(?:\.[\w-]+)*)(?=:|\.?(?:\s|$))/;
const GLOBAL_CONSTRAINTS_HEADING = /^#+[ \t]+Global Constraints/;
const HEADING = /^(#+)[ \t]/;
const HEADER_SEPARATOR = /^---[ \t]*$/;

// A shorter fence inside a Markdown example is part of the example.
function* planLines(lines) {
  let fence = '';
  for (const line of lines) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = '';
    }
    yield { line, inFence: Boolean(fence || marker) };
  }
}

/** Only the goal and binding constraints belong in every task brief. */
export function extractPlanContext(lines) {
  let inGoal = false;
  let inConstraints = false;
  let level = 0;
  const out = [];

  for (const { line, inFence } of planLines(lines)) {
    if (inGoal && (
      inFence || !line.trim() || HEADING.test(line) || HEADER_SEPARATOR.test(line) || /^\*\*[^*]+:\*\*/.test(line)
    )) {
      out.push('');
      inGoal = false;
    }
    if (!inFence && TASK_HEADING.test(line)) break;
    if (!inFence && !inConstraints && line.startsWith('**Goal:**')) inGoal = true;
    if (inGoal) {
      out.push(line);
      continue;
    }
    if (!inFence && !inConstraints && GLOBAL_CONSTRAINTS_HEADING.test(line)) {
      inConstraints = true;
      level = line.match(/^#+/)[0].length;
      out.push(line);
      continue;
    }

    if (!inFence && inConstraints && HEADING.test(line)) {
      const thisLevel = line.match(/^#+/)[0].length;
      if (thisLevel <= level) inConstraints = false;
    }
    if (!inFence && inConstraints && HEADER_SEPARATOR.test(line)) {
      inConstraints = false;
    }

    if (inConstraints) out.push(line);
  }

  return out;
}

/** The exact `### Task N: ...` block, including nested fenced code. */
export function extractTask(lines, taskNumber) {
  let level = 0;
  const out = [];

  for (const { line, inFence } of planLines(lines)) {
    if (!inFence) {
      const task = line.match(TASK_HEADING);
      const heading = line.match(HEADING);
      if (level && heading && (task || heading[1].length <= level)) break;
      if (task && task[2] === String(taskNumber)) level = task[1].length;
    }

    if (level) out.push(line);
  }

  return out;
}

/** @returns {string | null} the brief's full text, or null if the task wasn't found */
export function buildTaskBrief(planText, taskNumber) {
  const lines = planText.split(/\r?\n/);
  const taskLines = extractTask(lines, taskNumber);
  if (taskLines.length === 0) {
    return null;
  }

  const allLines = [...extractPlanContext(lines), ...taskLines];
  return `${allLines.join('\n')}\n`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length < 2 || args.length > 3) {
    console.error('usage: task-brief PLAN_FILE TASK_NUMBER [OUTFILE]');
    process.exit(2);
  }

  const [planFile, taskNumber, explicitOut] = args;

  let planText;
  try {
    planText = readFileSync(planFile, 'utf8');
  } catch {
    console.error(`no such plan file: ${planFile}`);
    process.exit(2);
  }

  let out = explicitOut;
  if (!out) {
    try {
      out = path.join(resolveWorkspace(planFile), `task-${taskNumber}-brief.md`);
    } catch (error) {
      console.error(error instanceof CliError ? error.message : String(error));
      process.exit(error instanceof CliError ? error.exitCode : 1);
    }
  }

  const brief = buildTaskBrief(planText, taskNumber);
  if (brief === null) {
    console.error(`task ${taskNumber} not found in ${planFile} (no heading matching 'Task ${taskNumber}')`);
    process.exit(3);
  }

  writeFileSync(out, brief);
  const lineCount = brief.split('\n').length - 1; // trailing newline -> no phantom empty last line
  console.log(`wrote ${out}: ${lineCount} lines`);
}
