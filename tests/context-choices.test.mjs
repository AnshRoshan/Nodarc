import assert from "node:assert/strict";
import test from "node:test";

import { groupChoices, workspaceChoices } from "../src/contextChoices.ts";

const groups = [
  { id: 4, scope: "org", name: "Studio", created_by: 1, member_count: 3 },
  { id: 5, scope: "personal", name: "Internal personal name", created_by: 3 },
  { id: 6, scope: "group", name: "Studio", created_by: 2, member_count: 1 },
];
const members = [
  { id: 1, name: "Morgan Lee", email: "morgan@example.invalid" },
  { id: 2, name: "", email: "private@example.invalid" },
  { id: 3, name: "handle@example.invalid", email: "other@example.invalid" },
];
const projects = [
  { id: 1, group_id: 4, name: "Design" },
  { id: 2, group_id: 6, name: "Design" },
  { id: 3, group_id: 5, name: "Private" },
];

test("groups preserve room identities and match only visible labels or summaries", () => {
  const choices = (q) => groupChoices(groups, projects, members, 3, q);
  assert.deepEqual(
    choices("").map((row) => row.group.id),
    [5, 4, 6],
  );
  assert.equal(choices("  LEE ")[0].group.id, 4);
  assert.equal(choices("member #2")[0].group.id, 6);
  assert.deepEqual(
    choices("owned by you").map((row) => row.group.id),
    [5],
  );
  assert.deepEqual(choices("@"), []);
  assert.deepEqual(choices("Internal personal name"), []);
  assert.deepEqual(
    groups.map((g) => g.id),
    [4, 5, 6],
  );
});

test("personal summaries identify the owner without promising exclusive access", () => {
  const forViewer = (id, query) => groupChoices(groups, projects, members, id, query);
  const adminAccess = "Org admins and the instance owner can access";
  assert.equal(forViewer(3, "Personal")[0].detail, `Owned by you · ${adminAccess}`);
  assert.equal(forViewer(1, "Personal")[0].detail, `Owned by Member #3 · ${adminAccess}`);
  assert.deepEqual(forViewer(3, "only you"), []);
  assert.deepEqual(forViewer(1, "@"), []);
});

test("group summaries use singular or plural project labels for visible projects", () => {
  const visibleProjects = [
    ...projects.filter((p) => p.group_id !== 6),
    { id: 4, group_id: 4, name: "Review" },
  ];
  const choices = (q) => groupChoices(groups, visibleProjects, members, 3, q);
  assert.equal(choices("2 projects")[0].detail, "3 members · 2 projects · by Morgan Lee");
  assert.equal(choices("0 projects")[0].detail, "1 member · 0 projects · by Member #2");
  assert.deepEqual(choices("workspace"), []);
  assert.equal(groupChoices(groups, projects, members, 3, "1 project")[0].detail, "3 members · 1 project · by Morgan Lee");
});

test("workspace results and count are limited to the selected group", () => {
  assert.deepEqual(
    workspaceChoices(projects, 4, "  deS ").visible.map((w) => w.id),
    [1],
  );
  assert.deepEqual(workspaceChoices(projects, 6, "private"), {
    total: 1,
    visible: [],
  });
  assert.deepEqual(workspaceChoices(projects, null, ""), {
    total: 0,
    visible: [],
  });
});
