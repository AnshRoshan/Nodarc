import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogContent,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogOverlay,
  Button,
  FormControl,
  FormLabel,
  Input,
  Text,
} from "@chakra-ui/react";
import { KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { DialogAction, dialogEnterAction } from "./dialogAction";

// Themed replacements for window.prompt / window.confirm, so nothing native
// (and unstyled) ever pops up.

// The caller closes immediately after a void (often async-starting) action.
// React may not have committed isOpen=false before another event arrives.
function useDialogVisit(isOpen: boolean, onClose: () => void) {
  const [visit] = useState(() => new DialogAction());
  useLayoutEffect(() => {
    visit.reset(isOpen);
    return () => visit.reset(false);
  }, [isOpen, visit]);
  return (action?: () => void) => {
    if (isOpen) visit.finish(action, onClose);
  };
}

type PromptProps = {
  isOpen: boolean;
  title: string;
  label?: string;
  placeholder?: string;
  initial?: string;
  cta?: string;
  onSubmit: (value: string) => void;
  onClose: () => void;
};

export function PromptModal({
  isOpen,
  title,
  label,
  placeholder,
  initial = "",
  cta = "Save",
  onSubmit,
  onClose,
}: PromptProps) {
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(initial);

  const finish = useDialogVisit(isOpen, onClose);
  useLayoutEffect(() => {
    if (isOpen) setValue(initial);
  }, [isOpen, initial]);

  function submit() {
    const v = value.trim();
    if (!v) return;
    finish(() => onSubmit(v));
  }

  function onKeyDown(e: KeyboardEvent) {
    const action = dialogEnterAction(e.nativeEvent);
    if (action === "ignore") return;
    e.preventDefault();
    if (action === "submit") submit();
  }

  return (
    <AlertDialog isOpen={isOpen} leastDestructiveRef={ref} onClose={() => finish()} isCentered>
      <AlertDialogOverlay bg="blackAlpha.600">
        <AlertDialogContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
          <AlertDialogHeader fontSize="md">{title}</AlertDialogHeader>
          <AlertDialogBody>
            <FormControl>
              {label && (
                <FormLabel>
                  {label}
                </FormLabel>
              )}
              <Input
                ref={ref}
                autoFocus
                value={value}
                placeholder={placeholder}
                onChange={(e) => setValue(e.target.value)}
                onKeyDown={onKeyDown}
              />
            </FormControl>
          </AlertDialogBody>
          <AlertDialogFooter gap={2}>
            <Button variant="ghost" onClick={() => finish()} color="ink.muted">
              Cancel
            </Button>
            <Button onClick={submit} isDisabled={!value.trim()}>
              {cta}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialogOverlay>
    </AlertDialog>
  );
}

type ConfirmProps = {
  isOpen: boolean;
  title: string;
  body: string;
  cta?: string;
  onConfirm: () => void;
  onClose: () => void;
};

export function ConfirmModal({
  isOpen,
  title,
  body,
  cta = "Delete",
  onConfirm,
  onClose,
}: ConfirmProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const finish = useDialogVisit(isOpen, onClose);
  return (
    <AlertDialog isOpen={isOpen} leastDestructiveRef={ref} onClose={() => finish()} isCentered>
      <AlertDialogOverlay bg="blackAlpha.600">
        <AlertDialogContent bg="surface.panel" border="1px solid" borderColor="surface.border" mx={4}>
          <AlertDialogHeader fontSize="md">{title}</AlertDialogHeader>
          <AlertDialogBody>
            <Text fontSize="sm" color="ink.muted">
              {body}
            </Text>
          </AlertDialogBody>
          <AlertDialogFooter gap={2}>
            <Button ref={ref} variant="ghost" onClick={() => finish()} color="ink.muted">
              Cancel
            </Button>
            <Button
              colorScheme="red"
              onClick={() => finish(onConfirm)}
            >
              {cta}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialogOverlay>
    </AlertDialog>
  );
}
