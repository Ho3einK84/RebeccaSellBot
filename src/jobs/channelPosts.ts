import type { Api } from 'grammy';
import type {
  ChannelPostService,
  ChannelTelegramTransport,
} from '../domain/services/ChannelPostService.js';
import { buildBroadcastInlineKeyboard, deliverRichTelegramMessage } from './broadcast.js';
import { logger } from '../infra/logger.js';
import { jobRunner } from './workerRuntime.js';

const CHANNEL_POSTS_POLL_MS = 30_000;
let timer: NodeJS.Timeout | null = null;

/** Build a concrete grammy-backed transport for `ChannelPostService`. */
export function createChannelTelegramTransport(
  api: Api,
  options: { webAppUrl?: string } = {}
): ChannelTelegramTransport {
  return {
    async getChatInfo(chatId: string) {
      const chat = await api.getChat(chatId);
      const me = await api.getMe();
      let canPost = false;
      try {
        const member = await api.getChatMember(chatId, me.id);
        if (member.status === 'creator') {
          canPost = true;
        } else if (member.status === 'administrator') {
          const adminMember = member as { can_post_messages?: boolean };
          canPost = adminMember.can_post_messages !== false;
        }
      } catch {
        canPost = false;
      }
      const chatRec = chat as {
        id: number | string;
        title?: string;
        username?: string;
        invite_link?: string;
      };
      return {
        chatId: String(chatRec.id ?? chatId),
        title: chatRec.title || chatId,
        username: chatRec.username ?? null,
        inviteLink: chatRec.invite_link ?? null,
        canPost,
      };
    },

    async sendPost(params) {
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
        options
      );
      if (!sent.message_id) throw new Error('TELEGRAM_SEND_NO_MESSAGE_ID');
      return { messageId: sent.message_id };
    },

    async editPost(params) {
      const replyMarkup = buildBroadcastInlineKeyboard(params.buttons, options.webAppUrl);
      const parseMode =
        params.parseMode === 'HTML' || params.parseMode === 'Markdown'
          ? params.parseMode
          : undefined;
      if (params.mediaType === 'photo' || params.mediaType === 'video') {
        await api.editMessageCaption(params.chatId, params.messageId, {
          caption: params.text,
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(replyMarkup
            ? { reply_markup: replyMarkup }
            : { reply_markup: { inline_keyboard: [] } }),
        });
      } else {
        await api.editMessageText(params.chatId, params.messageId, params.text, {
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...(replyMarkup
            ? { reply_markup: replyMarkup }
            : { reply_markup: { inline_keyboard: [] } }),
        });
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
  options: { webAppUrl?: string } = {}
): void {
  stopChannelPostsWorker();
  const transport = createChannelTelegramTransport(api, options);

  const tick = async () => {
    try {
      await jobRunner.run('channel-posts-scheduler', async () => {
        await service.processDueScheduledPosts(transport);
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
