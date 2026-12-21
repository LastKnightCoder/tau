import { useWorkspaceI18n } from "./workspace.i18n";
// 输入区是两行的一体卡片：上行写字，下行左边 ＋、「引用笔记」与思考强度，右下角一个位置三种状态——
// 生成中为停止、有文字或附件为发送、否则为语音 / 键盘切换。待发送的引用与图片挂在卡片第一行。
// 语音模式与微信一致：上行换成「按住 说话」，松手发送；再点键盘图标回到打字并弹出键盘。

import { useLayoutEffect, useRef, useState } from "react";
import { createStore, useStore, type StoreApi } from "zustand";
import { flushSync } from "react-dom";
import {
  ArrowUp,
  AtSign,
  Brain,
  Camera,
  Image as ImageIcon,
  Keyboard,
  Mic,
  Plus,
  Square,
  WandSparkles,
  X,
} from "lucide-react";
import { Textarea, cn } from "@tau/ui";
import type { AiSkillDescriptor } from "@tau/ai/skills";
import { THINKING_LEVEL_OPTIONS, type MentionRef, type ThinkingLevel } from "@tau/shared/chat-core";
import { ActionSheet } from "../../components/ActionSheet";
import {
  resolveExpectedKeyboardHeight,
  useKeyboardReservation,
  useKeyboardViewport,
} from "../../components/KeyboardViewportProvider";
import { toast } from "../../components/toast";
import type { ChatInput } from "../../services/aiChat/chatController";
import { ContentLinkPickerSheet } from "../cards/editorExtensions/ContentLinkPickerSheet";
import { imageFileToDataUrl, mentionFromPicker } from "./attachments";
import { MentionChip } from "./ChatMessages";
import { HoldToTalkBar } from "./VoiceSendButton";
import { SkillPickerSheet } from "./SkillPickerSheet";

const ROUND_BUTTON =
  "grid h-[38px] w-[38px] shrink-0 place-items-center rounded-full transition-transform active:scale-90";
const MAX_IMAGES = 4;
/** 抬手时位移超过此值视为滑动，不接管聚焦 */
const TAP_SLOP_PX = 10;

interface ComposerDraft {
  value: string;
  images: string[];
  mentions: MentionRef[];
  selectedSkills: AiSkillDescriptor[];
  unsent: ChatInput[];
  restored?: ChatInput;
}

/** 由阅读页持有，抽屉和停靠栏切换时按会话续写，离开该书即释放。 */
export type ChatDrafts = Map<string, StoreApi<ComposerDraft>>;

export function ChatComposer(props: {
  sessionId?: string;
  drafts?: ChatDrafts;
  running: boolean;
  embedded?: boolean;
  disabled?: boolean;
  placeholder?: string;
  databaseName?: string;
  /** 当前模型是否接受图片；不接受时拍照 / 相册置灰 */
  imageInput?: boolean;
  /** 待发送的引用（就近提问的选中片段 / 整篇）；由宿主持有，发送后清空 */
  mentions?: MentionRef[];
  onMentionsChange?(mentions: MentionRef[]): void;
  /** 引用存在且没写字时，输入框下方的快捷问法 */
  quickPrompts?: readonly { id: string; label: string; text: string }[];
  /** 思考强度：当前模型可选不止一档时才传，下排显示档位胶囊 */
  thinking?: {
    level: ThinkingLevel;
    options: readonly ThinkingLevel[];
    onPick(level: ThinkingLevel): void;
  };
  prepareInput?(input: ChatInput): ChatInput;
  onSend(input: ChatInput): boolean | Promise<boolean>;
  onStop(): void;
}) {
  const { t, locale } = useWorkspaceI18n();
  const { drafts, sessionId, embedded } = props;
  const [draft] = useState(
    () =>
      (sessionId && drafts?.get(sessionId)) ||
      createStore<ComposerDraft>(() => ({
        value: "",
        images: [],
        mentions: [],
        selectedSkills: [],
        unsent: [],
      }))
  );
  useLayoutEffect(() => {
    if (sessionId && drafts) drafts.set(sessionId, draft);
  }, [draft, drafts, sessionId]);
  const { value, images, selectedSkills, mentions: localMentions, unsent } = useStore(draft);
  const [voiceMode, setVoiceMode] = useState(false);
  const [plusOpen, setPlusOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const submitting = useRef(false);
  const touchStartRef = useRef<{ x: number; y: number } | null>(null);
  const reservation = useKeyboardReservation();
  const keyboardViewport = useKeyboardViewport();
  // 聚焦前先按预计键盘高度收起外壳，输入框在键盘升起前已在其上方，iOS 就不会平移整页把顶栏推出屏幕；
  // 键盘升到预留高度（或超时）后释放，之后按真实键盘布局
  const liftAboveKeyboard = () => {
    if (keyboardViewport.isKeyboardVisible) return;
    reservation.reserve(resolveExpectedKeyboardHeight(keyboardViewport));
    reservation.releaseWhenKeyboardShown();
  };
  const focusInput = () => {
    // 同步显示输入框并完成避让，再在当前点击内聚焦，避免隐藏元素聚焦失败。
    flushSync(() => {
      setVoiceMode(false);
      liftAboveKeyboard();
    });
    inputRef.current?.focus({ preventScroll: true });
    if (document.activeElement !== inputRef.current) reservation.releaseNow();
  };
  const cameraRef = useRef<HTMLInputElement>(null);
  const albumRef = useRef<HTMLInputElement>(null);
  const mentions = props.mentions ?? localMentions;
  const externalMentions = useRef(props.mentions);
  externalMentions.current = props.mentions;
  const restore = useRef<{ range: [number, number] | null; mentions?: MentionRef[] } | null>(null);
  useLayoutEffect(() => {
    const pending = restore.current;
    if (!pending || value !== draft.getState().value) return;
    restore.current = null;
    if (pending.range) inputRef.current?.setSelectionRange(...pending.range);
    if (pending.mentions?.length) props.onMentionsChange?.(pending.mentions);
  });
  const { thinking } = props;
  const thinkingOptions = THINKING_LEVEL_OPTIONS.map(option => ({
    value: option.value,
    label: t(`thinking.${option.value}.label`),
    short: t(`thinking.${option.value}.short`),
    description: t(`thinking.${option.value}.description`),
  }));
  const thinkingOption = thinkingOptions.find(option => option.value === thinking?.level);
  // 恢复的原稿可以原样重发，主动编辑后才重新取得宿主的上下文。
  const edit = (next: Partial<ComposerDraft>) => draft.setState({ ...next, restored: undefined });
  const setMentions = (next: MentionRef[]) => {
    edit({ mentions: next });
    props.onMentionsChange?.(next);
  };
  const text = value.trim();
  const hasPayload = !!text || images.length > 0;
  // 语音模式下只有图片（没写字）时也走「按住说话」，图片随这条语音一起发出
  const showSend = hasPayload && !(voiceMode && !text);

  const send = async (input: ChatInput, retry = false) => {
    if (props.running || props.disabled || submitting.current) return;
    const before = draft.getState();
    const field = inputRef.current;
    const range: [number, number] | null = field
      ? [field.selectionStart, field.selectionEnd]
      : null;
    const withSkills = selectedSkills.length
      ? { ...input, skillIds: selectedSkills.map(skill => skill.id) }
      : input;
    const payload =
      retry || input === before.restored ? input : (props.prepareInput?.(withSkills) ?? withSkills);
    submitting.current = true;
    // 提交时腾出输入框，回执只能恢复自己的内容，不能清除下一条草稿。
    if (!retry) {
      edit({ value: "", images: [], mentions: [], selectedSkills: [] });
      if (props.mentions?.length) props.onMentionsChange?.([]);
    }
    const cleared = draft.getState();
    let accepted = false;
    try {
      accepted = await props.onSend(payload);
    } catch {
      accepted = false;
    } finally {
      submitting.current = false;
    }
    if (retry) {
      if (accepted)
        draft.setState(state => ({ unsent: state.unsent.filter(item => item !== input) }));
      return;
    }
    if (accepted) return;
    if (
      draft.getState() !== cleared ||
      (externalMentions.current?.length && externalMentions.current !== props.mentions)
    ) {
      draft.setState(state => ({ unsent: [...state.unsent, payload] }));
      return;
    }
    // Activity 隐藏时会卸载 effect，原页面的草稿仍在，选区和外部引用待重新显示时恢复。
    restore.current = { range, mentions: props.mentions };
    draft.setState({ ...before, value: before.value || input.text, restored: payload });
    setVoiceMode(false);
  };
  const submit = () => {
    if (!hasPayload) return;
    send(draft.getState().restored ?? { text, mentions, images });
  };

  const addImages = async (files: FileList | null) => {
    const list = [...(files ?? [])].slice(0, MAX_IMAGES - images.length);
    if (!list.length) return;
    try {
      const urls = await Promise.all(list.map(imageFileToDataUrl));
      edit({ images: [...draft.getState().images, ...urls].slice(0, MAX_IMAGES) });
    } catch {
      toast.error(t("composer.imageFailed"));
    }
  };

  const imageHint =
    props.imageInput === false
      ? t("composer.imageUnsupported")
      : images.length >= MAX_IMAGES
        ? t("composer.imageLimit", { count: new Intl.NumberFormat(locale).format(MAX_IMAGES) })
        : undefined;
  const pickImage = (ref: typeof cameraRef) => {
    if (imageHint) return toast.info({ text: imageHint });
    ref.current?.click();
  };

  const toolButton = cn(
    "text-ink-2 flex h-[34px] shrink-0 items-center justify-center rounded-full border transition-transform active:scale-95",
    embedded ? "border-line-2/70" : "border-line-2"
  );
  const modeButton = cn(ROUND_BUTTON, "text-ink-1", embedded ? "bg-surface" : "bg-page");
  const trailing = props.running ? (
    <button
      type="button"
      aria-label={t("composer.stop")}
      onClick={props.onStop}
      className={cn(ROUND_BUTTON, "bg-ink-1 text-ink-inverse")}
    >
      <Square size={13} fill="currentColor" aria-hidden="true" />
    </button>
  ) : showSend ? (
    <button
      type="button"
      aria-label={t("composer.send")}
      disabled={props.disabled}
      onClick={submit}
      className={cn(ROUND_BUTTON, "bg-accent text-ink-inverse disabled:opacity-50")}
    >
      <ArrowUp size={18} strokeWidth={2.4} aria-hidden="true" />
    </button>
  ) : voiceMode ? (
    <button
      type="button"
      aria-label={t("composer.keyboard")}
      onClick={focusInput}
      className={modeButton}
    >
      <Keyboard size={18} aria-hidden="true" />
    </button>
  ) : (
    <button
      type="button"
      aria-label={t("composer.voice")}
      onClick={() => {
        reservation.releaseNow();
        inputRef.current?.blur();
        setVoiceMode(true);
      }}
      className={modeButton}
    >
      <Mic size={18} aria-hidden="true" />
    </button>
  );

  return (
    <div
      // 输入区由外壳贴在键盘上沿，本就可见；自动露出会对它 scrollIntoView，把整页往上卷
      data-kb-optout="true"
      className={cn("shrink-0 px-3 pt-2", embedded ? "mobile-chat-composer bg-surface" : "bg-page")}
      style={{
        paddingBottom: embedded ? undefined : "calc(var(--mobile-screen-safe-bottom) + 10px)",
      }}
    >
      {unsent.length > 0 && (
        <div className="mb-2 flex gap-2 overflow-x-auto">
          {unsent.map((item, index) => (
            <button
              type="button"
              key={index}
              disabled={props.running || props.disabled}
              className="text-danger max-w-full shrink-0 truncate text-sm"
              onClick={() => void send(item, true)}
            >
              {t("action.retry")} · {item.text || t("composer.album")}
            </button>
          ))}
        </div>
      )}
      {mentions.length > 0 && !hasPayload && !props.running && props.quickPrompts?.length ? (
        <div className="scrollbar-hide -mx-3 mb-2 flex gap-2 overflow-x-auto px-3">
          {props.quickPrompts.map(prompt => (
            <button
              key={prompt.id}
              type="button"
              disabled={props.disabled}
              onClick={() => send({ text: prompt.text, mentions })}
              className="bg-surface text-ink-2 text-tau-sm h-[30px] shrink-0 rounded-full px-3 transition-transform active:scale-95"
            >
              {prompt.label}
            </button>
          ))}
        </div>
      ) : null}
      <div
        className={cn(
          "mobile-chat-card rounded-[26px] pt-3 pr-2.5 pb-2.5 pl-3.5",
          embedded
            ? "bg-surface-hover outline-ink-1/10 focus-within:outline-ink-1/20 outline-1 -outline-offset-1 transition-[outline-color]"
            : "bg-surface shadow-card"
        )}
      >
        <div className={embedded ? "mobile-chat-draft" : "contents"}>
          {selectedSkills.length > 0 && (
            <div className="scrollbar-hide mb-2.5 flex gap-2 overflow-x-auto">
              {selectedSkills.map(skill => (
                <button
                  key={skill.id}
                  type="button"
                  aria-label={t("composer.removeSkill", { name: skill.name })}
                  className="bg-accent-soft text-accent-text text-tau-sm flex shrink-0 items-center gap-1 rounded-full px-2.5 py-1"
                  onClick={() =>
                    edit({
                      selectedSkills: selectedSkills.filter(item => item.id !== skill.id),
                    })
                  }
                >
                  <WandSparkles size={13} aria-hidden="true" />
                  {skill.name}
                  <X size={12} aria-hidden="true" />
                </button>
              ))}
            </div>
          )}
          {(mentions.length > 0 || images.length > 0) && (
            <div className="scrollbar-hide mb-2.5 flex items-center gap-2 overflow-x-auto">
              {mentions.map((mention, index) => (
                <MentionChip
                  key={`${mention.contentId}:${index}`}
                  mention={mention}
                  onRemove={() => setMentions(mentions.filter((_, other) => other !== index))}
                />
              ))}
              {images.map((image, index) => (
                <span key={index} className="mobile-chat-image relative h-12 w-12 shrink-0">
                  <img src={image} alt="" className="h-full w-full rounded-xl object-cover" />
                  <button
                    type="button"
                    aria-label={t("composer.removeImage")}
                    onClick={() => edit({ images: images.filter((_, other) => other !== index) })}
                    className="bg-ink-1 text-ink-inverse absolute -top-1.5 -right-1.5 grid h-5 w-5 place-items-center rounded-full"
                  >
                    <X size={12} aria-hidden="true" />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
        {voiceMode ? (
          <div className="mr-1 flex">
            <HoldToTalkBar
              embedded={embedded}
              disabled={props.disabled || props.running}
              onSend={spoken => send({ text: spoken, mentions, images })}
            />
          </div>
        ) : null}
        <Textarea
          data-unstyled
          ref={inputRef}
          rows={1}
          hidden={voiceMode}
          value={value}
          placeholder={props.placeholder ?? t("composer.placeholder")}
          onBlur={() => reservation.releaseNow()}
          onTouchStart={event => {
            const touch = event.touches[0];
            touchStartRef.current = touch ? { x: touch.clientX, y: touch.clientY } : null;
          }}
          onTouchEnd={event => {
            const start = touchStartRef.current;
            touchStartRef.current = null;
            const touch = event.changedTouches[0];
            if (!start || !touch || document.activeElement === inputRef.current) return;
            if (Math.hypot(touch.clientX - start.x, touch.clientY - start.y) > TAP_SLOP_PX) return;
            // 按下时抬高会让输入框在抬手前移走，iOS 与 Android 都按原落点命中别处而不聚焦；
            // 改为抬手时取消系统默认聚焦，抬高与聚焦在同一手势内完成
            event.preventDefault();
            focusInput();
          }}
          onChange={event => {
            const next = event.currentTarget.value;
            // 输入 @ 直接打开笔记选择，@ 本身不留在正文里
            if (next.length === value.length + 1 && next.endsWith("@")) {
              edit({ value: next.slice(0, -1) });
              setPickerOpen(true);
              return;
            }
            edit({ value: next });
          }}
          onKeyDown={event => {
            if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submit();
            }
          }}
          className={cn(
            "text-ink-1 placeholder:text-ink-3 field-sizing-content max-h-36 min-h-6 w-full resize-none bg-transparent pr-2 text-[15.5px] leading-normal outline-none",
            voiceMode ? "hidden" : "block"
          )}
        />
        <div className="mobile-chat-tools mt-2.5 flex items-center gap-1.5">
          <button
            type="button"
            aria-label={t("composer.add")}
            onClick={() => setPlusOpen(true)}
            className={cn(toolButton, "w-[34px]")}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
          <button
            type="button"
            aria-label={t("composer.mention")}
            onClick={() => setPickerOpen(true)}
            className={cn(toolButton, "text-tau-sm gap-1 pr-3 pl-2.5")}
          >
            <AtSign size={15} aria-hidden="true" />
            <span>{t("composer.mention")}</span>
          </button>
          {thinking && (
            <button
              type="button"
              aria-label={t("composer.thinkingCurrent", { label: thinkingOption?.label ?? "" })}
              disabled={props.running}
              onClick={() => setThinkingOpen(true)}
              className={cn(toolButton, "text-tau-sm gap-1 pr-3 pl-2.5 disabled:opacity-50")}
            >
              <Brain size={15} aria-hidden="true" />
              <span>{thinkingOption?.short ?? t("thinking.off.short")}</span>
            </button>
          )}
          <span className="flex-1" />
          {trailing}
        </div>
      </div>
      <input
        ref={cameraRef}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        onChange={event => {
          void addImages(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <input
        ref={albumRef}
        type="file"
        accept="image/*"
        multiple
        hidden
        onChange={event => {
          void addImages(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <ActionSheet
        open={plusOpen}
        items={[
          {
            label: t("composer.camera"),
            icon: <Camera size={18} />,
            desc: imageHint,
            onClick: () => pickImage(cameraRef),
          },
          {
            label: t("composer.album"),
            icon: <ImageIcon size={18} />,
            desc: imageHint,
            onClick: () => pickImage(albumRef),
          },
          {
            label: t("composer.mention"),
            icon: <AtSign size={18} />,
            onClick: () => setPickerOpen(true),
          },
          ...(props.databaseName
            ? [
                {
                  label: t("skill.select"),
                  icon: <WandSparkles size={18} />,
                  onClick: () => setSkillsOpen(true),
                },
              ]
            : []),
        ]}
        onClose={() => setPlusOpen(false)}
      />
      {thinking && (
        <ActionSheet
          open={thinkingOpen}
          title={t("composer.thinking")}
          subtitle={t("composer.thinkingHint")}
          items={thinkingOptions
            .filter(option => thinking.options.includes(option.value))
            .map(option => ({
              key: option.value,
              label: option.label,
              desc: option.description,
              selected: option.value === thinking.level,
              onClick: () => thinking.onPick(option.value),
            }))}
          onClose={() => setThinkingOpen(false)}
        />
      )}
      <ContentLinkPickerSheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        onSelect={result => {
          const mention = mentionFromPicker(result);
          if (!mentions.some(item => !item.quote && item.contentId === mention.contentId))
            setMentions([...mentions, mention]);
          setPickerOpen(false);
          focusInput();
        }}
      />
      {skillsOpen && props.databaseName && (
        <SkillPickerSheet
          databaseName={props.databaseName}
          selected={selectedSkills}
          onChange={selectedSkills => edit({ selectedSkills })}
          onClose={() => setSkillsOpen(false)}
        />
      )}
    </div>
  );
}
