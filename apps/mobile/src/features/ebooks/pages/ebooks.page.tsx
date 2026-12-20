/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { lazy, Suspense } from "react";
const EbooksPage = lazy(() =>
  import("../EbooksPage").then(module => ({ default: module.EbooksPage }))
);
import { definePage, useNavigator } from "../../../router";

function EbooksScreen() {
  const navigator = useNavigator();

  return (
    <Suspense fallback={null}>
      <EbooksPage
        onBack={() => navigator.goBack("ui")}
        onOpenBook={(kind, id) => navigator.push("ebookDetail", { kind, id })}
      />
    </Suspense>
  );
}

export default definePage({
  key: "ebooks",
  match: "single",
  params: {},
  component: EbooksScreen,
});
