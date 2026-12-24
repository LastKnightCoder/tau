import { PageSchematic } from "@tau/whiteboard";
import { memo, useSyncExternalStore, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { prepareBuiltinWhiteboardTypes } from "@tau/whiteboard/contracts";
import { DocumentPageSchematic } from "@tau/whiteboard/collaboration";
import { desktopContentPlugins } from "../../../../shared/content-plugins";

/** 列表预览直接使用启动定义目录，不创建画布或激活插件。 */
export const DesktopPageSchematic = memo(function DesktopPageSchematic(
  props: Omit<ComponentProps<typeof PageSchematic>, "definitions">
) {
  const revision = useSyncExternalStore(
    desktopContentPlugins.subscribe,
    desktopContentPlugins.getRevision,
    desktopContentPlugins.getRevision
  );
  const query = useQuery({
    queryKey: ["whiteboard-schematic-contracts", revision],
    queryFn: async () => ({
      catalog: await desktopContentPlugins.prepareWhiteboardContracts(),
      builtins: await prepareBuiltinWhiteboardTypes(),
    }),
    staleTime: Infinity,
  });
  return (
    <DocumentPageSchematic
      {...props}
      types={query.data?.builtins.types}
      catalog={query.data?.catalog}
      definitions={desktopContentPlugins.whiteboardElements}
    />
  );
});
