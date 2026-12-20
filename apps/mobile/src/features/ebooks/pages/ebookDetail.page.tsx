/* eslint-disable react-refresh/only-export-components -- 页面声明由宿主 glob 注册。 */
import { lazy, Suspense } from "react";
const EbookDetailPage = lazy(() =>
  import("../EbookDetailPage").then(module => ({ default: module.EbookDetailPage }))
);
import {
  createPageSchema,
  definePage,
  paramNumber,
  paramOneOf,
  paramOptional,
  paramString,
  useNavigator,
  usePage,
} from "../../../router";

const ebookDetailSchema = createPageSchema({
  kind: paramOneOf("ebook", "pdf"),
  id: paramNumber(),
  cfi: paramOptional(paramString()),
  chapter: paramOptional(paramNumber()),
  annotationId: paramOptional(paramNumber()),
  page: paramOptional(paramNumber()),
});

type EbookDetailParams = typeof ebookDetailSchema.type;

function EbookDetailScreen() {
  const { params } = usePage<EbookDetailParams>();
  const navigator = useNavigator();

  return (
    <Suspense fallback={null}>
      <EbookDetailPage
        kind={params.kind}
        id={params.id}
        initialCfi={params.cfi}
        initialPage={params.page}
        initialChapter={params.chapter}
        initialAnnotationId={params.annotationId}
        onBack={() => navigator.goBack("ui")}
      />
    </Suspense>
  );
}

export default definePage({
  key: "ebookDetail",
  match: "params",
  getId: p => `${p.kind}:${p.id}`,
  params: ebookDetailSchema.schema,
  component: EbookDetailScreen,
});
