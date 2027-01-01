import { useCallback, useLayoutEffect, useState } from "react";
import type { InkSelectionSource } from "@tau/ink/selection";
import { createScopedCard } from "@/commands/card";
import { useDatabaseCommands } from "@/hooks/useDatabaseCommands";
import { isMainWindow } from "@/utils/window-role";
import { RecognitionDialog } from "./RecognitionDialog";

const cardCommands = { createScopedCard };

export function useInkRecognition(databaseName: string, page: string | number) {
  const [source, setSource] = useState<InkSelectionSource>();
  const { commands, connectionId } = useDatabaseCommands(cardCommands, databaseName);
  const open = useCallback((selection: InkSelectionSource) => setSource(selection), []);
  useLayoutEffect(() => () => setSource(undefined), [databaseName, connectionId, page]);
  return {
    open: isMainWindow() && connectionId ? open : undefined,
    dialog: source && connectionId && (
      <RecognitionDialog
        source={source}
        close={() => setSource(active => (active === source ? undefined : active))}
        databaseName={databaseName}
        connectionId={connectionId}
        createCard={commands.createScopedCard}
      />
    ),
  };
}
