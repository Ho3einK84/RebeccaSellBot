import type { Api } from 'grammy';
import type {
  ChannelPostService,
  ChannelTelegramTransport,
} from '../domain/services/ChannelPostService.js';
import { convertLegacyMarkdownToHtml, stripTelegramHtmlTags } from '../telegram/richHtml.js';
import { isEntityParseError } from '../telegram/rendering.js';
import { buildBroadcastInlineKeyboard, deliverRichTelegramMessage } from './broadcast.js';
import { logger } from '../infra/logger.js';
import { jobRunner } from './workerRuntime.js';

const CHANNEL_POSTS_POLL_MS = 30_000;
let timer: NodeJS.Timeout | null = null;

/** Build a concrete grammy-backed transport for `ChannelPostService`. */
export function createChannelTelegramTransport(
  api: Api,
  options: { webAppUrl?: string; resolveWebAppUrl?: () => string | undefined } = {}
): ChannelTelegramTransport {
  let cachedMe: { id: number; username?: string } | null = null;
  const getBotIdentity = async (): Promise<{ id: number; username?: string }> => {
    if (cachedMe) return cachedMe;
    const me = await api.getMe();
    cachedMe = { id: me.id, username: me.username };
    return cachedMe;
  };
  const currentWebAppUrl = () => options.resolveWebAppUrl?.() ?? options.webAppUrl;

  return {
    async getChatInfo(chatId: string) {
      const chat = await api.getChat(chatId);
      const me = await getBotIdentity();
      const chatRec = chat as {
        id: number | string;
        type?: string;
        title?: string;
        username?: string;
        invite_link?: string;
      };
      let canPost = false;
      try {
        const member = await api.getChatMember(chatId, me.id);
        if (member.status === 'creator') {
          canPost = true;
        } else if (member.status === 'administrator') {
          const adminMember = member as { can_post_messages?: boolean };
          canPost =
            chatRec.type === 'channel'
              ? adminMember.can_post_messages === true
              : adminMember.can_post_messages !== false;
        }
      } catch {
        canPost = false;
      }
      return {
        chatId: String(chatRec.id ?? chatId),
        title: chatRec.title || chatId,
        username: chatRec.username ?? null,
        inviteLink: chatRec.invite_link ?? null,
        canPost,
      };
    },

    async sendPost(params) {
      const me = await getBotIdentity().catch(() => ({ id: 0, username: undefined }));
      const sent = await deliverRichTelegramMessage(
        api,
        params.chatId,
        {
          message: params.text,
          parseMode: params.parseMode,
          mediaType: params.mediaType,
          mediaFileId: params.mediaFileId,
          buttonsJson: params.buttons.length > 0 ? JSON.stringify(params.buttons) : null,
          disableNotification: params.disableNotification,
          pinMessage: params.pinMessage,
        },
        {
          webAppUrl: currentWebAppUrl(),
          channelMode: true,
          botUsername: me.username,
        }
      );
      if (!sent.message_id) throw new Error('TELEGRAM_SEND_NO_MESSAGE_ID');
      return { messageId: sent.message_id };
    },

    async editPost(params) {
      const me = await getBotIdentity().catch(() => ({ id: 0, username: undefined }));
      const replyMarkup = buildBroadcastInlineKeyboard(params.buttons, currentWebAppUrl(), {
        channelMode: true,
        botUsername: me.username,
      });
      let text = params.text;
      let parseMode: 'HTML' | undefined;
      if (params.parseMode === 'HTML') {
        parseMode = 'HTML';
      } else if (params.parseMode === 'Markdown') {
        text = convertLegacyMarkdownToHtml(params.text);
        parseMode = 'HTML';
      }
      const sendEdit = async (payloadText: string, mode?: 'HTML') => {
        if (params.mediaType === 'photo' || params.mediaType === 'video') {
          await api.editMessageCaption(params.chatId, params.messageId, {
            caption: payloadText,
            ...(mode ? { parse_mode: mode } : {}),
            ...(replyMarkup
              ? { reply_markup: replyMarkup }
              : { reply_markup: { inline_keyboard: [] } }),
          });
        } else {
          await api.editMessageText(params.chatId, params.messageId, payloadText, {
            ...(mode ? { parse_mode: mode } : {}),
            ...(replyMarkup
              ? { reply_markup: replyMarkup }
              : { reply_markup: { inline_keyboard: [] } }),
          });
        }
      };

      try {
        await sendEdit(text, parseMode);
      } catch (err) {
        if (parseMode && isEntityParseError(err)) {
          const plainFallback = parseMode === 'HTML' ? stripTelegramHtmlTags(text) : params.text;
          logger.warn(
            { chatId: params.chatId, messageId: params.messageId, err },
            'Channel post edit entity parse failed; retrying safely as plain text'
          );
          await sendEdit(plainFallback, undefined);
        } else {
          throw err;
        }
      }
    },

    async deletePost(params) {
      await api.deleteMessage(params.chatId, params.messageId);
    },
  };
}

export function startChannelPostsWorker(
  service: ChannelPostService,
  api: Api,
  options: { webAppUrl?: string; resolveWebAppUrl?: () => string | undefined } = {}
): void {
  stopChannelPostsWorker();
  const transport = createChannelTelegramTransport(api, options);

  const tick = async () => {
    try {
      await jobRunner.run('channel-posts-scheduler', async (runnerSignal) => {
        await service.processDueScheduledPosts(transport, runnerSignal);
      });
    } catch (err) {
      logger.warn({ err }, 'Scheduled channel posts worker tick failed');
    }
  };

  timer = setInterval(() => {
    void tick();
  }, CHANNEL_POSTS_POLL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  logger.info('Scheduled channel posts worker started');
}

export function stopChannelPostsWorker(): void {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}
