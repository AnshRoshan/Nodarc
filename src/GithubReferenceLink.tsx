import {
  Box,
  Icon,
  IconButton,
  Menu,
  MenuButton,
  MenuDivider,
  MenuGroup,
  MenuItem,
  MenuList,
  Portal,
  useToast,
} from "@chakra-ui/react";
import type { ReactNode } from "react";
import { VscEllipsis } from "react-icons/vsc";

import type { GithubReferenceContext } from "./chatRepositoryReferences";

/**
 * Explicit local actions, not a remote preview. Keeping ordinary anchors
 * means the app makes no background request and doesn't need GitHub tokens,
 * a server proxy, or a more permissive connect-src policy.
 */
export default function GithubReferenceLink({
  context,
  children,
}: {
  context: GithubReferenceContext;
  children: ReactNode;
}) {
  const toast = useToast();
  async function copyLink() {
    try {
      await navigator.clipboard.writeText(context.href);
      toast({ title: "GitHub link copied", status: "success", duration: 1500 });
    } catch {
      toast({
        title: "Couldn't copy the GitHub link",
        description: "Use your browser’s context menu on the original link.",
        status: "error",
        duration: 2500,
      });
    }
  }
  return (
    <Box as="span">
      <a href={context.href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
      <Menu isLazy placement="bottom-start">
        <MenuButton
          as={IconButton}
          aria-label={`GitHub shortcuts for ${context.title}`}
          title="Open GitHub shortcuts"
          icon={<Icon as={VscEllipsis} boxSize="13px" />}
          variant="ghost"
          size="xs"
          h="24px"
          minW="24px"
          ml={0.5}
          verticalAlign="middle"
        />
        <Portal>
          <MenuList minW="205px" maxW="280px" overflowWrap="anywhere">
            <MenuGroup title="GitHub pages (new tab)">
              {context.actions.map(({ label, href }) => (
                <MenuItem
                  key={href}
                  as="a"
                  href={href}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {label}
                </MenuItem>
              ))}
            </MenuGroup>
            <MenuDivider />
            <MenuItem onClick={copyLink}>Copy GitHub link</MenuItem>
          </MenuList>
        </Portal>
      </Menu>
    </Box>
  );
}
