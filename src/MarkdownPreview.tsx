import {
  Box,
  Center,
  Flex,
  Icon,
  IconButton,
  Spinner,
  Text,
  Tooltip,
  useColorMode,
} from "@chakra-ui/react";
import {
  type ReactNode,
  useDeferredValue,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { VscCheck, VscCopy } from "react-icons/vsc";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";

import * as api from "./api";
import { workspaceLinkTarget } from "./workspaceLinkTarget";

import { buildMarkdownOutline, headingFragment, type OutlineEntry } from "./markdownOutline";

// React IDs are unique across the mounted preview instances. The DOM IDs are
// internal locators, not the document's user-visible fragment aliases.
function previewHeading(level: 1 | 2 | 3 | 4 | 5 | 6) {
  return function PreviewHeading({ children }: { children?: ReactNode }) {
    const id = useId();
    return (
      <Box
        as={`h${level}`}
        id={`md-heading-${id}`}
        data-markdown-heading={level}
        tabIndex={-1}
        _focusVisible={{ outline: "2px solid", outlineColor: "brand.400", outlineOffset: "2px" }}
      >
        {children}
      </Box>
    );
  };
}

const previewHeadings = {
  h1: previewHeading(1),
  h2: previewHeading(2),
  h3: previewHeading(3),
  h4: previewHeading(4),
  h5: previewHeading(5),
  h6: previewHeading(6),
};
const HEADING_SELECTOR = "[data-markdown-heading]";

function OutlineLinks({ outline, jump }: { outline: OutlineEntry[]; jump: (id: string) => boolean }) {
  return <>{outline.map(item => (
    <Box
      as="button"
      type="button"
      key={item.id}
      display="block"
      w="full"
      py={1}
      pl={(item.level - 1) * 3}
      fontSize="12px"
      lineHeight={1.45}
      textAlign="left"
      color="ink.muted"
      _hover={{ color: "ink.base" }}
      _focusVisible={{ outline: "2px solid", outlineColor: "brand.400", outlineOffset: "-2px" }}
      onClick={() => jump(item.id)}
    >
      {item.text}
    </Box>
  ))}</>;
}

function Mermaid({ code, dark }: { code: string; dark: boolean }) {
  const reactId = useId();
  const [svg, setSvg] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    setSvg("");
    setError("");
    void import("mermaid")
      .then(async ({ default: mermaid }) => {
        mermaid.initialize({
          startOnLoad: false,
          theme: dark ? "dark" : "default",
          securityLevel: "strict",
        });
        return mermaid.render(`mmd-${reactId.replace(/:/g, "")}`, code);
      })
      .then(({ svg: rendered }) => {
        if (active) setSvg(rendered);
      })
      .catch((reason) => {
        if (active)
          setError(reason instanceof Error ? reason.message : String(reason));
      });
    return () => {
      active = false;
    };
  }, [code, dark, reactId]);

  if (error) {
    return (
      <Box
        role="alert"
        color="state.bad"
        fontSize="sm"
        fontFamily="mono"
        whiteSpace="pre-wrap"
        my={4}
      >
        Mermaid diagram: {error}
      </Box>
    );
  }
  if (!svg) {
    return (
      <Center role="status" gap={2} minH="120px" my={4} color="ink.muted">
        <Spinner size="sm" />
        <Text fontSize="sm">Rendering diagram...</Text>
      </Center>
    );
  }
  return (
    <Box
      as="figure"
      aria-label="Mermaid diagram"
      my={5}
      p={4}
      overflowX="auto"
      border="1px solid"
      borderColor="surface.border"
      borderRadius="lg"
      bg="surface.panel"
      sx={{ "& svg": { maxW: "100%", height: "auto", mx: "auto" } }}
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Box
      my={4}
      border="1px solid"
      borderColor="surface.border"
      borderRadius="lg"
      overflow="hidden"
      bg="surface.raised"
    >
      <Flex
        align="center"
        h="34px"
        px={3}
        borderBottom="1px solid"
        borderColor="surface.border"
        bg="surface.panel"
      >
        <Text
          flex={1}
          fontSize="11px"
          color="ink.subtle"
          fontFamily="mono"
          textTransform="lowercase"
        >
          {language || "text"}
        </Text>
        <Tooltip label={copied ? "Copied" : "Copy code"}>
          <IconButton
            aria-label={copied ? "Code copied" : "Copy code"}
            icon={<Icon as={copied ? VscCheck : VscCopy} />}
            size="xs"
            variant="ghost"
            onClick={() => {
              void navigator.clipboard.writeText(code).then(() => {
                setCopied(true);
                window.setTimeout(() => setCopied(false), 1500);
              });
            }}
          />
        </Tooltip>
      </Flex>
      <Box
        as="pre"
        m={0}
        p={4}
        overflowX="auto"
        fontSize="13px"
        lineHeight={1.65}
      >
        <code className={language ? `language-${language}` : undefined}>
          {code}
        </code>
      </Box>
    </Box>
  );
}

const previewSx = {
  "& h1": {
    fontSize: "2rem",
    fontWeight: 750,
    mt: 8,
    mb: 3,
    letterSpacing: "-0.025em",
    lineHeight: 1.2,
  },
  "& h2": {
    fontSize: "1.5rem",
    fontWeight: 700,
    mt: 8,
    mb: 3,
    pb: 2,
    borderBottom: "1px solid",
    borderColor: "surface.border",
    letterSpacing: "-0.015em",
  },
  "& h3": { fontSize: "1.2rem", fontWeight: 700, mt: 6, mb: 2 },
  "& h4, & h5, & h6": { fontWeight: 700, mt: 5, mb: 2 },
  "& p": { lineHeight: 1.75, my: 3 },
  "& a": {
    color: "brand.400",
    textDecoration: "underline",
    textUnderlineOffset: "3px",
  },
  "& ul, & ol": { pl: 6, my: 3 },
  "& li": { mb: 1.5, lineHeight: 1.65 },
  "& li > input[type=checkbox]": {
    mr: 2,
    accentColor: "var(--chakra-colors-brand-500)",
  },
  "& :not(pre) > code": {
    fontFamily: "mono",
    fontSize: "0.85em",
    bg: "surface.hover",
    px: 1.5,
    py: 0.5,
    borderRadius: "sm",
  },
  "& blockquote": {
    borderLeft: "1px solid",
    borderColor: "brand.400",
    bg: "surface.panel",
    px: 4,
    py: 2,
    my: 5,
    color: "ink.muted",
  },
  "& th, & td": {
    border: "1px solid",
    borderColor: "surface.border",
    px: 3,
    py: 2,
  },
  "& th": { bg: "surface.hover", fontWeight: 700 },
  "& img": { maxW: "100%", borderRadius: "lg", my: 4 },
  "& hr": { borderColor: "surface.border", my: 8 },
};

function MarkdownPreview({
  text,
  file,
  workspaceFiles,
  onOpenFile,
}: {
  text: string;
  file?: api.FileRow;
  workspaceFiles: api.FileRow[];
  onOpenFile: (id: number) => void;
}) {
  const { colorMode } = useColorMode();
  const deferredText = useDeferredValue(text);
  const scrollBox = useRef<HTMLDivElement>(null);
  const article = useRef<HTMLElement>(null);
  const [outline, setOutline] = useState<OutlineEntry[]>([]);

  // Read the headings actually rendered by the Markdown parser. This avoids
  // phantom entries from fences and includes nested or setext headings.
  useLayoutEffect(() => {
    const next = buildMarkdownOutline(Array.from(
      article.current?.querySelectorAll<HTMLElement>(HEADING_SELECTOR) ?? [],
      element => ({
        id: element.id,
        level: Number(element.getAttribute("data-markdown-heading")),
        text: element.textContent?.trim() || "Heading",
      }),
    ));
    setOutline(previous => previous.length === next.length &&
      previous.every((item, i) =>
        item.id === next[i].id && item.level === next[i].level &&
        item.text === next[i].text && item.alias === next[i].alias,
      ) ? previous : next);
  }, [deferredText]);

  function jumpToHeading(id: string): boolean {
    const target = Array.from(article.current?.querySelectorAll<HTMLElement>(HEADING_SELECTOR) ?? [])
      .find(element => element.id === id);
    const scroller = scrollBox.current;
    if (!target || !scroller) return false;
    // Only scroll this preview, not the other split pane or the app route.
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
    target.focus({ preventScroll: true });
    return true;
  }

  return (
    <Box
      ref={scrollBox}
      flex={1}
      minH={0}
      minW={0}
      overflowY="auto"
      bg="surface.bg"
      color="ink.base"
      px={{ base: 3, md: 5 }}
      py={{ base: 4, md: 5 }}
      sx={{
        containerType: "inline-size",
        "& .md-outline-wide": { display: "none" },
        "& .md-outline-compact": { display: "block" },
        "& .md-preview-layout": { flexDirection: "column", gap: 3 },
        "@container (min-width: 860px)": {
          "& .md-outline-wide": { display: "block" },
          "& .md-outline-compact": { display: "none" },
          "& .md-preview-layout": { flexDirection: "row", gap: 8 },
        },
      }}
    >
      <Flex className="md-preview-layout" w="100%" align="flex-start">
        {outline.length >= 2 && <>
          <Box as="details" className="md-outline-compact" w="full">
            <Box as="summary" cursor="pointer" color="ink.muted" fontSize="sm" fontWeight={600}>
              On this page ({outline.length})
            </Box>
            <Box as="nav" aria-label="On this page" maxH="min(40vh, 240px)" overflowY="auto">
              <OutlineLinks outline={outline} jump={jumpToHeading} />
            </Box>
          </Box>
          <Box
            as="nav"
            className="md-outline-wide"
            aria-label="On this page"
            order={1}
            position="sticky"
            top={4}
            w="190px"
            maxH="calc(100vh - 160px)"
            overflowY="auto"
            flexShrink={0}
          >
            <Text
              fontSize="11px"
              fontWeight={700}
              color="ink.subtle"
              mb={2}
              textTransform="uppercase"
              letterSpacing="0.06em"
            >
              On this page
            </Text>
            <OutlineLinks outline={outline} jump={jumpToHeading} />
          </Box>
        </>}
        <Box ref={article} as="article" minW={0} flex={1} sx={previewSx} fontSize="15px" w="full">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              ...previewHeadings,
              pre({ children }) {
                return <>{children}</>;
              },
              code({ node, className, children, ...props }) {
                void node;
                const language =
                  /language-([\w-]+)/.exec(className || "")?.[1] ?? "";
                const code = String(children).replace(/\n$/, "");
                if (language === "mermaid")
                  return <Mermaid code={code} dark={colorMode === "dark"} />;
                if (language || code.includes("\n"))
                  return <CodeBlock language={language} code={code} />;
                return (
                  <code className={className} {...props}>
                    {children}
                  </code>
                );
              },
              table({ children }) {
                return (
                  <Box overflowX="auto" my={5}>
                    <Box
                      as="table"
                      w="max-content"
                      minW="100%"
                      sx={{ borderCollapse: "collapse" }}
                    >
                      {children}
                    </Box>
                  </Box>
                );
              },
              a({ href, children, node: _node, ...props }) {
                const link = workspaceLinkTarget(href, file, workspaceFiles);
                const resolved = link
                  ? api.rawUrl(link.file) + link.suffix
                  : href;
                const external =
                  !!resolved && /^(https?:)?\/\//i.test(resolved);
                return (
                  <a
                    href={resolved}
                    target={external ? "_blank" : undefined}
                    rel={external ? "noreferrer" : undefined}
                    {...props}
                    onClick={(event) => {
                      // Modified clicks and other native URL behaviors retain
                      // their existing semantics, including stable links.
                      if (
                        event.defaultPrevented ||
                        event.button !== 0 ||
                        event.altKey ||
                        event.ctrlKey ||
                        event.metaKey ||
                        event.shiftKey
                      ) return;
                      const anchor = headingFragment(href);
                      const local = anchor === null ? undefined : outline.find(item => item.alias === anchor);
                      if (local && jumpToHeading(local.id)) {
                        event.preventDefault();
                        return;
                      }
                      // Suffixes and external links keep their native behavior.
                      if (!link || link.suffix) return;
                      event.preventDefault();
                      onOpenFile(link.file.id);
                    }}
                  >
                    {children}
                  </a>
                );
              },
              img({ src, alt, node: _node, ...props }) {
                const link = workspaceLinkTarget(src, file, workspaceFiles);
                return (
                  <img
                    src={link ? api.rawUrl(link.file) + link.suffix : src}
                    alt={alt || ""}
                    loading="lazy"
                    {...props}
                  />
                );
              },
            }}
          >
            {deferredText || "*Nothing to preview yet.*"}
          </ReactMarkdown>
        </Box>
      </Flex>
    </Box>
  );
}

export default MarkdownPreview;
