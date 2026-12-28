import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import {
  chatRepositoryReferences,
  githubReferenceContext,
} from "../src/chatRepositoryReferences.ts";

function render(body) {
  return renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: [remarkGfm],
        rehypePlugins: [chatRepositoryReferences],
        components: {
          a: ({ node, href, children }) =>
            React.createElement(
              "a",
              {
                href,
                "data-ref": node?.properties.dataCortexReference
                  ? "yes"
                  : undefined,
              },
              children,
            ),
        },
      },
      body,
    ),
  );
}

test("links typed GitHub repositories and pull requests without altering message text", () => {
  assert.equal(
    render("See (repo:example-kit/.github), then pr:example-kit/demo#42."),
    '<p>See (<a href="https://github.com/example-kit/.github" data-ref="yes">repo:example-kit/.github</a>), then <a href="https://github.com/example-kit/demo/pull/42" data-ref="yes">pr:example-kit/demo#42</a>.</p>',
  );
});

test("does not nest links or change code or image alt text", () => {
  const html = render(
    "[repo:example/demo](#note) `pr:example/demo#3`\n\n```\nrepo:example/demo\n```\n\n![repo:example/demo](/local.png)",
  );
  assert.ok(!html.includes("data-ref"));
  assert.ok(html.includes("<code>pr:example/demo#3</code>"));
  assert.ok(html.includes('<a href="#note">repo:example/demo</a>'));
});

test("rejects ambiguous or malformed references rather than linking prefixes", () => {
  const body = [
    "pr:example/demo",
    "repo:example/demo#42",
    "pr:example/demo#0",
    "pr:example/demo#03",
    "pr:example/demo#2/commits",
    "repo:example/demo?secret=value",
    "repo:example/a%2Fb",
    "repo:bad--owner/demo",
    "repo:example/..",
    "prefix:repo:example/demo",
    "repo:example/demo@other",
    "example/demo#5",
  ].join(" ");
  assert.ok(!render(body).includes("data-ref"));
});

test("media-like names are normal marked references; no embeds or fetched metadata", () => {
  const html = render("repo:example/demo.mp3");
  assert.ok(
    html.includes('href="https://github.com/example/demo.mp3" data-ref="yes"'),
  );
  assert.doesNotMatch(html, /<(audio|img|video|iframe)\b/);
});

test("explicit issue references preserve text and do not alter code or ordinary links", () => {
  assert.equal(
    render("Review issue:example/demo#12."),
    '<p>Review <a href="https://github.com/example/demo/issues/12" data-ref="yes">issue:example/demo#12</a>.</p>',
  );
  assert.ok(
    !render("`issue:example/demo#2` [issue:example/demo#2](#note)").includes(
      "data-ref",
    ),
  );
  assert.ok(
    !render(
      "issue:example/demo issue:example/demo#0 issue:example/demo#01 issue:example/demo#2/comments",
    ).includes("data-ref"),
  );
});

test("canonical reference context routes only to useful GitHub pages", () => {
  const repo = "https://github.com/example/demo";
  assert.deepEqual(
    githubReferenceContext(repo).actions.map((x) => x.href),
    [repo, repo + "/issues", repo + "/pulls", repo + "/actions"],
  );
  const pull = repo + "/pull/42";
  assert.deepEqual(
    githubReferenceContext(pull).actions.map((x) => x.href),
    [pull, pull + "/files", pull + "/commits", pull + "/checks"],
  );
  const issue = repo + "/issues/42";
  assert.deepEqual(
    githubReferenceContext(issue).actions.map((x) => x.href),
    [issue, repo + "/issues", repo],
  );
  assert.equal(githubReferenceContext(issue).href, issue);
  assert.equal(
    githubReferenceContext("https://github.com/example/.github").href,
    "https://github.com/example/.github",
  );
});

test("context refuses noncanonical URLs and never constructs arbitrary destinations", () => {
  for (const url of [
    "https://github.com.example.invalid/example/demo",
    "http://github.com/example/demo",
    "https://github.com:443/example/demo",
    "https://x@github.com/example/demo",
    "https://github.com/example/..",
    "https://github.com/example/%2Fprivate",
    "https://github.com/example/demo?secret=value",
    "https://github.com/example/demo#anchor",
    "https://github.com/example/demo/pull/03",
    "https://github.com/example/demo/issues/0",
    "https://github.com/example/demo/pull/2/files",
    "https://github.com/bad--owner/demo",
  ])
    assert.equal(githubReferenceContext(url), null, url);
});
