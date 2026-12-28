import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { SiCss, SiDocker, SiSass } from "react-icons/si";
import { VscFile, VscFolder } from "react-icons/vsc";
import { fileIcon, folderIcon } from "../src/fileIcon.ts";

test("stylesheet entries use the current CSS icon, with Sass distinct", () => {
  const css = fileIcon("app/styles.THEME.CSS");
  assert.equal(css.icon, SiCss);
  assert.equal(css.color, "#2965f1");
  assert.match(renderToStaticMarkup(createElement(css.icon, { color: css.color })), /<svg\b/);
  assert.equal(fileIcon("style.scss").icon, SiSass);
  assert.equal(fileIcon("docker/Dockerfile").icon, SiDocker);
});

test("prototype-like file and directory names get renderable fallbacks", () => {
  for (const name of ["constructor", "__proto__", "app.constructor", "app.__proto__"]) {
    const file = fileIcon("sub/" + name);
    assert.equal(file.icon, VscFile, name);
    assert.match(renderToStaticMarkup(createElement(file.icon, { color: file.color })), /<svg\b/);
  }
  for (const name of ["__proto__", "constructor"]) {
    assert.deepEqual(folderIcon(name), { icon: VscFolder, color: "#c6923e" });
  }
  assert.equal(folderIcon("SRC").color, "#6b93d6");
});
