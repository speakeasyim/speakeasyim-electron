import { BaseHandler } from '../base/BaseHandler.js';
import { listAccountDeletionTasks } from '../../accountDeletionService.js';
import { RATE_LIMIT_POLICY_IDS } from '../../rateLimitPolicies.js';

export class ListAccountDeletionTasksHandler extends BaseHandler {
  constructor() {
    super();
    this.handlerName = 'ListAccountDeletionTasksHandler';
    this.auditLog = false;
    this.rateLimitPolicyId = RATE_LIMIT_POLICY_IDS.WS_E2EE_DELIVERY;
  }

  getMetadata() {
    return {
      event: 'listAccountDeletionTasks',
      category: 'e2ee',
      description: 'List durable secure account deletion work assigned to this user',
      requiresAuth: true
    };
  }

  async validateMessage(message, context) {
    await super.validateMessage(message, context);
    const data = message?.data;
    if (!data || typeof data !== 'object' || Array.isArray(data) || Object.keys(data).length !== 0) {
      throw new Error('listAccountDeletionTasks data must be an empty object');
    }
  }

  async execute(socket, message) {
    const tasks = await listAccountDeletionTasks(socket.user.id);
    await this.sendSuccess(socket, {
      event: 'accountDeletionTasks',
      data: { tasks },
      id: message.id
    });
    return { success: true, tasks };
  }
}
