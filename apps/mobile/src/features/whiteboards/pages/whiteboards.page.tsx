/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { lazy, Suspense } from "react";
import { definePage } from "../../../router";

const Library = lazy(() => import("../WhiteboardsPage"));
function LibraryScreen() {
  return (
    <Suspense fallback={null}>
      <Library />
    </Suspense>
  );
}

export default definePage({
  key: "whiteboards",
  match: "single",
  params: {},
  component: LibraryScreen,
});
