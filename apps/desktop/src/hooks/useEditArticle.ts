import { useEffect, useRef, useState } from "react";
import { useMemoizedFn } from "ahooks";
import type { Descendant, Editor } from "slate";

import { getContentLength } from "@/utils";
import { sameTags } from "@/utils/tags";
import type { IArticle } from "@/types";
import { DEFAULT_ARTICLE_CONTENT } from "@/constants";
import { articleCommands } from "@/commands/contracts/article";
import { getWindowDatabaseConnection } from "@/services/command-context";
import useSettingStore from "@/stores/useSettingStore";
import { useDatabaseCommands } from "./useDatabaseCommands";
import { useDatabaseQuery } from "./useDatabaseQuery";

const useEditArticle = (articleId?: number, onLoadError?: () => void) => {
  const [readonly, setReadonly] = useState(false);
  const databaseName = useSettingStore(state => state.setting.database.active);
  const { commands, connectionId } = useDatabaseCommands(articleCommands, databaseName);
  const loaded = useRef<string | undefined>(undefined);
  const scope = `${databaseName}:${connectionId}`;
  const query = useDatabaseQuery(
    articleCommands,
    { databaseName, connectionId },
    {
      queryKey: ["articles", "detail", databaseName, connectionId, articleId],
      queryFn: commands => commands.getById.call(articleId ?? 0),
      enabled: Boolean(articleId && databaseName),
    }
  );
  const initLoading = Boolean(articleId) && query.isPending;
  const loadError = query.error;
  const [initValue, setInitValue] = useState<Descendant[]>(DEFAULT_ARTICLE_CONTENT);
  const [editingArticle, setEditingArticle] = useState<IArticle | undefined>(undefined);

  const prevArticle = useRef<IArticle | undefined>(undefined);

  const onArticleUpdated = useMemoizedFn((article: IArticle) => {
    if (article.id !== articleId) return;
    const previous = prevArticle.current;
    const fresh =
      loaded.current !== scope ||
      previous?.id !== article.id ||
      previous.contentId !== article.contentId;
    if (fresh) setInitValue(article.content);
    setEditingArticle(current => {
      if (fresh || !current || current.id !== article.id || !previous) return article;
      // 文档会话中的标题和正文可能已领先于数据库投影。
      return {
        ...article,
        title: current.title,
        content: current.content,
        count: current.count,
        tags: sameTags(current.tags, previous.tags) ? article.tags : current.tags,
      };
    });
    prevArticle.current = article;
    loaded.current = scope;
  });
  useEffect(() => {
    if (query.data) onArticleUpdated(query.data);
  }, [query.data, articleId, scope, onArticleUpdated]);
  useEffect(() => {
    if (query.error) onLoadError?.();
  }, [query.error, onLoadError]);

  const onInit = useMemoizedFn((editor: Editor, content: Descendant[]) => {
    if (!editor) return;
    const wordsCount = getContentLength(content);
    setEditingArticle(current => current && { ...current, count: wordsCount });
  });

  const onContentChange = useMemoizedFn((content: Descendant[]) => {
    const wordsCount = getContentLength(content);
    setEditingArticle(current => current && { ...current, content, count: wordsCount });
  });

  const onTitleChange = useMemoizedFn((title: string) => {
    setEditingArticle(current =>
      current && current.title !== title ? { ...current, title } : current
    );
  });

  const onAddTag = useMemoizedFn((tag: string) => {
    setEditingArticle(current =>
      current && !current.tags.includes(tag)
        ? { ...current, tags: [...current.tags, tag] }
        : current
    );
  });

  const onDeleteTag = useMemoizedFn((tag: string) => {
    setEditingArticle(
      current => current && { ...current, tags: current.tags.filter(t => t !== tag) }
    );
  });

  const onTagsChange = useMemoizedFn((tags: string[]) => {
    setEditingArticle(current => current && { ...current, tags });
  });

  const saveArticle = useMemoizedFn(async () => {
    const previous = prevArticle.current;
    if (
      !editingArticle ||
      loaded.current !== scope ||
      previous?.id !== editingArticle.id ||
      sameTags(editingArticle.tags, previous.tags)
    )
      return null;
    // 置顶由列表和文章切换器独立写入，回执中的其他字段不代表本地编辑。
    const saved = await commands.patchScoped.call({
      databaseName,
      id: editingArticle.id,
      patch: { tags: editingArticle.tags },
    });
    if (
      getWindowDatabaseConnection()?.connectionId !== connectionId ||
      loaded.current !== scope ||
      prevArticle.current?.id !== saved.id ||
      prevArticle.current.contentId !== saved.contentId
    )
      return null;
    prevArticle.current = saved;
    return saved;
  });

  const toggleReadOnly = useMemoizedFn(() => {
    setReadonly(prev => !prev);
  });

  const clear = useMemoizedFn(() => {
    setInitValue(DEFAULT_ARTICLE_CONTENT);
    setEditingArticle(undefined);
    prevArticle.current = undefined;
  });

  return {
    readonly,
    initValue,
    initLoading,
    loadError,
    editingArticle,
    onInit,
    onContentChange,
    onTitleChange,
    onAddTag,
    onDeleteTag,
    onTagsChange,
    saveArticle,
    toggleReadOnly,
    clear,
    onArticleUpdated,
  };
};

export default useEditArticle;
