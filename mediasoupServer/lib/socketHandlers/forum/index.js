import {
    AddForumReactionHandler,
    CreateForumBoardHandler,
    CreateForumPollReplyHandler,
    CreateForumReplyHandler,
    CreateForumThreadHandler,
    DeleteForumBoardHandler,
    DeleteForumReplyHandler,
    DeleteForumThreadHandler,
    DiscardForumFileAttachmentUploadHandler,
    FinalizeForumFileAttachmentUploadHandler,
    GetForumSnapshotHandler,
    GetForumPollResultsHandler,
    GetForumThreadHistoryPageHandler,
    GetForumThreadSnapshotHandler,
    GetForumUnreadCountsHandler,
    MarkForumThreadReadHandler,
    RemoveForumReactionHandler,
    UploadForumFileAttachmentHandler,
    UpdateForumBoardHandler,
    UpdateForumThreadHandler,
    VoteForumPollHandler
} from './ForumHandlers.js';

const FORUM_HANDLER_REGISTRY = Object.freeze([
    {
        event: 'getForumSnapshot',
        createHandler: () => new GetForumSnapshotHandler()
    },
    {
        event: 'createForumBoard',
        createHandler: () => new CreateForumBoardHandler()
    },
    {
        event: 'updateForumBoard',
        createHandler: () => new UpdateForumBoardHandler()
    },
    {
        event: 'deleteForumBoard',
        createHandler: () => new DeleteForumBoardHandler()
    },
    {
        event: 'createForumThread',
        createHandler: () => new CreateForumThreadHandler()
    },
    {
        event: 'updateForumThread',
        createHandler: () => new UpdateForumThreadHandler()
    },
    {
        event: 'deleteForumThread',
        createHandler: () => new DeleteForumThreadHandler()
    },
    {
        event: 'deleteForumReply',
        createHandler: () => new DeleteForumReplyHandler()
    },
    {
        event: 'getForumThreadSnapshot',
        createHandler: () => new GetForumThreadSnapshotHandler()
    },
    {
        event: 'getForumThreadHistoryPage',
        createHandler: () => new GetForumThreadHistoryPageHandler()
    },
    {
        event: 'createForumReply',
        createHandler: () => new CreateForumReplyHandler()
    },
    {
        event: 'createForumPollReply',
        createHandler: () => new CreateForumPollReplyHandler()
    },
    {
        event: 'uploadForumFileAttachment',
        createHandler: () => new UploadForumFileAttachmentHandler()
    },
    {
        event: 'finalizeForumFileAttachmentUpload',
        createHandler: () => new FinalizeForumFileAttachmentUploadHandler()
    },
    {
        event: 'discardForumFileAttachmentUpload',
        createHandler: () => new DiscardForumFileAttachmentUploadHandler()
    },
    {
        event: 'addForumReaction',
        createHandler: () => new AddForumReactionHandler()
    },
    {
        event: 'removeForumReaction',
        createHandler: () => new RemoveForumReactionHandler()
    },
    {
        event: 'votePoll',
        createHandler: () => new VoteForumPollHandler()
    },
    {
        event: 'getPollResults',
        createHandler: () => new GetForumPollResultsHandler()
    },
    {
        event: 'markForumThreadRead',
        createHandler: () => new MarkForumThreadReadHandler()
    },
    {
        event: 'getForumUnreadCounts',
        createHandler: () => new GetForumUnreadCountsHandler()
    }
]);

export function registerForumHandlers(router) {
    const registeredHandlers = [];

    for (const { event, createHandler } of FORUM_HANDLER_REGISTRY) {
        const handler = createHandler();
        router.registerHandler(event, handler);
        registeredHandlers.push({
            event,
            handler: handler.handlerName
        });
    }

    return registeredHandlers;
}

export const FORUM_MESSAGE_TYPES = [
    ...FORUM_HANDLER_REGISTRY.map(({ event }) => event)
];

export default {
    registerForumHandlers,
    FORUM_MESSAGE_TYPES
};
