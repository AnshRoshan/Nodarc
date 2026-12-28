import { Box, Flex, HStack, Text } from "@chakra-ui/react";
import { FiFileText, FiHash } from "react-icons/fi";

// An example, never live workspace data. No animation, WebGL, network requests
// or focusable mock controls: the only actions on the landing page are real.
export default function SharedSurfaceHero() {
  return (
    <Box as="figure" m={0} minW={0} maxW="640px" w="100%" mx="auto">
      <Box border="1px solid" borderColor="surface.borderStrong" borderRadius="18px"
        overflow="hidden" bg="surface.panel" boxShadow="pop" aria-hidden="true">
        <Flex align="center" justify="space-between" gap={2} borderBottom="1px solid"
          borderColor="surface.border" px={{ base: 4, md: 6 }} py={3}>
          <HStack spacing={2} color="ink.base">
            <FiHash />
            <Text fontWeight={650} fontSize="sm">studio</Text>
          </HStack>
          <Text color="ink.muted" fontSize="xs">Juniper Studio</Text>
        </Flex>
        <Box p={{ base: 4, md: 6 }}>
          <Text textStyle="eyebrow" color="ink.subtle" mb={4}>Today</Text>
          <Flex align="start" gap={3}>
            <Flex boxSize="30px" flexShrink={0} align="center" justify="center"
              borderRadius="8px" bg="accent.tint" color="accent.hi" fontSize="sm">M</Flex>
            <Box minW={0}>
              <Text fontSize="sm" fontWeight={650}>Mira</Text>
              <Text fontSize="sm" color="ink.muted" mt={1}>The studio brief is ready for another pair of eyes.</Text>
              <HStack spacing={2.5} border="1px solid" borderColor="surface.border" bg="surface.bg"
                borderRadius="9px" mt={3} px={3} py={2} w="fit-content">
                <FiFileText />
                <Box>
                  <Text fontSize="xs" fontWeight={650}>Studio brief.md</Text>
                  <Text fontSize="xs" color="ink.subtle">Shared document</Text>
                </Box>
              </HStack>
            </Box>
          </Flex>
          <Flex gap={3} align="start" mt={5}>
            <Flex boxSize="30px" flexShrink={0} align="center" justify="center"
              borderRadius="8px" border="1px solid" borderColor="surface.border" fontSize="sm">J</Flex>
            <Box>
              <Text fontSize="sm" fontWeight={650}>Juno</Text>
              <Text fontSize="sm" color="ink.muted" mt={1}>Added the sketches. Let’s walk through them here.</Text>
            </Box>
          </Flex>
        </Box>
      </Box>
      <Text as="figcaption" color="ink.muted" fontSize="xs" mt={2} px={1}>
        Example workspace: two teammates sharing a document in a channel.
      </Text>
    </Box>
  );
}
