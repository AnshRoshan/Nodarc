import { useColorMode } from "@chakra-ui/react";
import { useEffect } from "react";

import { canvasColor } from "./canvasPalette";

/** Follow Chakra's persisted preference, not the operating system or the route. */
export default function BrowserChrome() {
  const { colorMode } = useColorMode();
  useEffect(() => {
    document
      .querySelector<HTMLMetaElement>('meta[name="theme-color"]')
      ?.setAttribute("content", canvasColor[colorMode]);
  }, [colorMode]);
  return null;
}
