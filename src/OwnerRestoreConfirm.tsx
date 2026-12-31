import { AlertDialog, AlertDialogBody, AlertDialogContent, AlertDialogFooter, AlertDialogHeader,
  AlertDialogOverlay, Box, Button, Stack, Text } from "@chakra-ui/react";
import { useRef } from "react";

/** Deliberate destructive review of the selected file's metadata only.
 * Nothing reads archive bytes, previews its contents, or invokes transport here. */
export default function OwnerRestoreConfirm({file,onCancel,onConfirm}: {
  file: File; onCancel: () => void; onConfirm: () => void;
}) {
  const cancel=useRef<HTMLButtonElement>(null);
  return <AlertDialog isOpen onClose={onCancel} leastDestructiveRef={cancel} returnFocusOnClose={false}
    scrollBehavior="inside" isCentered motionPreset="none" size="md">
    <AlertDialogOverlay bg="blackAlpha.600" />
    <AlertDialogContent maxW={{base:"calc(100% - 24px)",md:"28rem"}} minW={0} mx={3}
      bg="surface.panel" border="1px solid" borderColor="surface.border">
      <AlertDialogHeader fontSize="md">Replace this entire instance?</AlertDialogHeader>
      <AlertDialogBody>
        <Stack spacing={3} fontSize="sm">
          <Box p={3} border="1px solid" borderColor="surface.border" borderRadius="md" minW={0}>
            <Text color="ink.muted" fontSize="xs">Selected archive</Text>
            <Text fontWeight="semibold" data-owner-restore-filename dir="auto" sx={{unicodeBidi:"isolate"}}
              whiteSpace="pre-wrap" overflowWrap="anywhere">{file.name}</Text>
            <Text color="ink.muted" fontSize="xs">{file.size.toLocaleString()} bytes · Contents and scope not yet verified</Text>
          </Box>
          <Text>Every organization, account, workspace, file and chat currently here will be replaced, and everyone signed out. This is not a merge.</Text>
          <Text color="ink.muted">Confirm that you have a protected backup, the original data key, and have rehearsed recovery on a separate installation.</Text>
        </Stack>
      </AlertDialogBody>
      <AlertDialogFooter gap={2} flexWrap="wrap">
        <Button ref={cancel} type="button" minH="44px" variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button type="button" minH="44px" maxW="100%" colorScheme="red" onClick={onConfirm}>Replace everything</Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}
