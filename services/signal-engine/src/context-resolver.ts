import { randomUUID } from 'node:crypto';
import type {
  SignalActionType,
  SignalLifecycleStatus,
  SignalObservation,
  SignalRevisionRecord,
  StoredSignal,
} from '../../../packages/contracts/src/signal.js';
import { parseSignal } from './parser.js';
import { applyTargetChanges } from './update-parser.js';

export interface MessageContextInput {
  sourceId: string;
  telegramMessageId: string;
  replyToTelegramMessageId?: string;
  content?: string;
  messageAt: string;
  editedAt?: string;
}

export interface ContextResolutionResult {
  action: 'created' | 'updated' | 'unchanged' | 'ambiguous';
  signal?: StoredSignal;
  revision?: SignalRevisionRecord;
  observation: SignalObservation;
  reason?: string;
}

const ACTIVE_STATUSES: SignalLifecycleStatus[] = ['OBSERVED', 'ACTIVE', 'MODIFIED'];

export class SignalContextResolver {
  resolveMessage(
    message: MessageContextInput,
    existingSignals: StoredSignal[],
  ): ContextResolutionResult {
    const observation = parseSignal(message.content, message.telegramMessageId);

    // If message is ambiguous from parsing alone (e.g. contradictory directions), return ambiguous
    if (observation.classification === 'AMBIGUOUS') {
      return {
        action: 'ambiguous',
        observation,
        reason: observation.ambiguityReasons?.join('; ') ?? 'Ambiguous message content.',
      };
    }

    // If message is unclassified chat without trading instruction, leave unresolved
    if (observation.classification === 'UNCLASSIFIED' || (!observation.direction && !observation.action)) {
      return {
        action: 'unchanged',
        observation,
        reason: 'Message contains no classified trading instructions or actions.',
      };
    }

    // Check if this is an edit to a message that already produced a root signal
    const rootSignalForThisMessage = existingSignals.find(
      (s) => s.rootTelegramMessageId === message.telegramMessageId && s.sourceId === message.sourceId,
    );

    if (rootSignalForThisMessage) {
      // Message edit scenario on root signal
      const updatedVersion = rootSignalForThisMessage.version + 1;
      const updatedSignal: StoredSignal = {
        ...rootSignalForThisMessage,
        instrument: observation.instrument ?? rootSignalForThisMessage.instrument,
        direction: observation.direction ?? rootSignalForThisMessage.direction,
        entrySpecification: observation.entry,
        stopLoss: observation.stopLoss ?? rootSignalForThisMessage.stopLoss,
        takeProfitLevels: observation.takeProfits.length > 0
          ? observation.takeProfits
          : rootSignalForThisMessage.takeProfitLevels,
        version: updatedVersion,
        lastActionType: 'ENTRY',
        updatedAt: message.editedAt ?? new Date().toISOString(),
      };

      const revision: SignalRevisionRecord = {
        id: randomUUID(),
        signalId: updatedSignal.id,
        revisionNumber: updatedVersion,
        sourceMessageId: message.telegramMessageId,
        telegramMessageId: message.telegramMessageId,
        actionType: 'ENTRY',
        structuredInterpretation: observation,
        uncertainty: {
          warnings: observation.warnings,
          ambiguityReasons: observation.ambiguityReasons,
        },
        explanation: `Root signal message edited (Revision ${updatedVersion}).`,
        createdAt: message.editedAt ?? new Date().toISOString(),
      };

      return {
        action: 'updated',
        signal: updatedSignal,
        revision,
        observation,
      };
    }

    // Case 1: New root entry signal (has direction and instrument, and is not just an update action)
    if (observation.direction && observation.instrument && !observation.action) {
      const signalId = randomUUID();
      const status: SignalLifecycleStatus = observation.warnings.length === 0 ? 'ACTIVE' : 'OBSERVED';
      const now = message.messageAt ?? new Date().toISOString();

      const newSignal: StoredSignal = {
        id: signalId,
        sourceId: message.sourceId,
        rootMessageId: message.telegramMessageId,
        rootTelegramMessageId: message.telegramMessageId,
        instrument: observation.instrument,
        direction: observation.direction,
        entrySpecification: observation.entry,
        stopLoss: observation.stopLoss,
        takeProfitLevels: observation.takeProfits,
        lifecycleStatus: status,
        version: 1,
        lastActionType: 'ENTRY',
        createdAt: now,
        updatedAt: now,
        relatedMessageIds: [message.telegramMessageId],
      };

      const revision: SignalRevisionRecord = {
        id: randomUUID(),
        signalId,
        revisionNumber: 1,
        sourceMessageId: message.telegramMessageId,
        telegramMessageId: message.telegramMessageId,
        actionType: 'ENTRY',
        structuredInterpretation: observation,
        uncertainty: {
          warnings: observation.warnings,
          ambiguityReasons: observation.ambiguityReasons,
        },
        explanation: `Initial signal observed from message ${message.telegramMessageId}.`,
        createdAt: now,
      };

      return {
        action: 'created',
        signal: newSignal,
        revision,
        observation,
      };
    }

    // Case 2: Follow-up action / update command (e.g. CLOSE, BREAKEVEN, MODIFY_SL, PARTIAL_CLOSE, CANCEL)
    if (observation.action) {
      const targetSignal = this.resolveTargetSignal(message, observation, existingSignals);

      if (targetSignal.kind === 'none') {
        const ambiguousObs: SignalObservation = {
          ...observation,
          classification: 'AMBIGUOUS',
          ambiguityReasons: ['No active signal found matching this update.'],
          warnings: [...observation.warnings, 'Unmatched update: no active signal found to apply this action.'],
        };
        return {
          action: 'ambiguous',
          observation: ambiguousObs,
          reason: 'No active signal found matching this update.',
        };
      }

      if (targetSignal.kind === 'ambiguous') {
        const ambiguousObs: SignalObservation = {
          ...observation,
          classification: 'AMBIGUOUS',
          ambiguityReasons: [
            `Multiple active candidate signals (${targetSignal.candidates.length}) match; explicit reply-to reference required.`,
          ],
          warnings: [
            ...observation.warnings,
            'Ambiguous update: multiple active signals match without an explicit reply reference.',
          ],
        };
        return {
          action: 'ambiguous',
          observation: ambiguousObs,
          reason: `Multiple active candidate signals (${targetSignal.candidates.map((s) => s.rootTelegramMessageId).join(', ')}) match; explicit reply-to reference required.`,
        };
      }

      // Unambiguous target signal found!
      const target = targetSignal.signal;

      // Check if target signal is already terminal (CLOSED, CANCELLED or SOURCE_DELETED)
      if (target.lifecycleStatus === 'CLOSED' || target.lifecycleStatus === 'CANCELLED' || target.lifecycleStatus === 'SOURCE_DELETED') {
        const ambiguousObs: SignalObservation = {
          ...observation,
          classification: 'AMBIGUOUS',
          ambiguityReasons: [
            `Cannot apply action '${observation.action.type}' because target signal ${target.rootTelegramMessageId} is already ${target.lifecycleStatus}.`,
          ],
          warnings: [
            ...observation.warnings,
            `Target signal ${target.rootTelegramMessageId} is already ${target.lifecycleStatus}; conflicting update ignored.`,
          ],
        };
        return {
          action: 'ambiguous',
          signal: target,
          observation: ambiguousObs,
          reason: `Target signal is already ${target.lifecycleStatus}.`,
        };
      }

      // Apply the action deterministically
      const actionType: SignalActionType = observation.action.type;
      let newStatus: SignalLifecycleStatus = target.lifecycleStatus;
      let newStopLoss = target.stopLoss;
      const targetChanges = observation.action.parameters?.targets ?? [];
      const newTakeProfits = targetChanges.length > 0 ? applyTargetChanges(target.takeProfitLevels, targetChanges) : target.takeProfitLevels;
      const targetsText = targetChanges.length > 0 ? ` Take-profit now ${newTakeProfits.join(', ')}.` : '';
      if (targetChanges.length > 0) {
        // The stop to compare with: the one in this message if it also moves the stop.
        const stop = Number(observation.action.parameters?.price ?? target.stopLoss);
        const wrongSide = newTakeProfits.some((tp) => tp !== 'OPEN' && (target.direction === 'BUY' ? Number(tp) <= stop : Number(tp) >= stop));
        if (wrongSide) {
          const reason = `Conflicting TP modification: the new take-profit is on the wrong side of the stop-loss (${stop}).`;
          return {
            action: 'ambiguous',
            signal: target,
            observation: { ...observation, classification: 'AMBIGUOUS', ambiguityReasons: [reason], warnings: [...observation.warnings, 'Conflicting TP modification ignored.'] },
            reason,
          };
        }
      }
      let explanation = `Action ${actionType} applied from message ${message.telegramMessageId}.`;

      switch (actionType) {
        case 'BREAKEVEN': {
          newStatus = 'MODIFIED';
          if (target.entrySpecification.price) {
            newStopLoss = target.entrySpecification.price;
            explanation = `Stop-loss moved to breakeven at entry price ${target.entrySpecification.price}.`;
          } else if (target.entrySpecification.range) {
            newStopLoss = target.entrySpecification.range.min;
            explanation = `Stop-loss moved to breakeven at range min ${target.entrySpecification.range.min}.`;
          } else {
            explanation = 'Stop-loss marked breakeven (entry price was not numerically established).';
          }
          break;
        }
        case 'MODIFY_SL': {
          newStatus = 'MODIFIED';
          if (observation.action.parameters?.price) {
            const proposedSl = Number(observation.action.parameters.price);
            const firstTpNumeric = newTakeProfits.length > 0 && newTakeProfits[0] !== 'OPEN'
              ? Number(newTakeProfits[0])
              : undefined;

            if (target.direction === 'BUY' && firstTpNumeric !== undefined && proposedSl >= firstTpNumeric) {
              const conflictObs: SignalObservation = {
                ...observation,
                classification: 'AMBIGUOUS',
                ambiguityReasons: [
                  `Conflicting SL modification: proposed stop-loss (${observation.action.parameters.price}) is at or above take-profit (${target.takeProfitLevels[0]}) on a BUY signal.`,
                ],
                warnings: [
                  ...observation.warnings,
                  `Conflicting SL modification ignored: new stop-loss is at or above take-profit.`,
                ],
              };
              return {
                action: 'ambiguous',
                signal: target,
                observation: conflictObs,
                reason: `Conflicting SL modification: proposed stop-loss is at or above take-profit.`,
              };
            }

            if (target.direction === 'SELL' && firstTpNumeric !== undefined && proposedSl <= firstTpNumeric) {
              const conflictObs: SignalObservation = {
                ...observation,
                classification: 'AMBIGUOUS',
                ambiguityReasons: [
                  `Conflicting SL modification: proposed stop-loss (${observation.action.parameters.price}) is at or below take-profit (${target.takeProfitLevels[0]}) on a SELL signal.`,
                ],
                warnings: [
                  ...observation.warnings,
                  `Conflicting SL modification ignored: new stop-loss is at or below take-profit.`,
                ],
              };
              return {
                action: 'ambiguous',
                signal: target,
                observation: conflictObs,
                reason: `Conflicting SL modification: proposed stop-loss is at or below take-profit.`,
              };
            }

            newStopLoss = observation.action.parameters.price;
            explanation = `Stop-loss modified to ${newStopLoss}.`;
          }
          break;
        }
        case 'MODIFY_TP': {
          newStatus = 'MODIFIED';
          explanation = 'Take-profit modified.';
          break;
        }
        case 'PARTIAL_CLOSE': {
          newStatus = 'MODIFIED';
          const pct = observation.action.parameters?.percentage ?? 50;
          explanation = `Partial close of ${pct}% recorded.`;
          break;
        }
        case 'CLOSE': {
          newStatus = 'CLOSED';
          explanation = `Signal closed completely via message ${message.telegramMessageId}.`;
          break;
        }
        case 'CANCEL': {
          newStatus = 'CANCELLED';
          explanation = `Pending order cancelled via message ${message.telegramMessageId}.`;
          break;
        }
        case 'STATUS_UPDATE': {
          explanation = observation.action.parameters?.explanation ?? 'Status update applied.';
          break;
        }
      }

      const updatedVersion = target.version + 1;
      const relatedMessageIds = target.relatedMessageIds.includes(message.telegramMessageId)
        ? target.relatedMessageIds
        : [...target.relatedMessageIds, message.telegramMessageId];

      const updatedSignal: StoredSignal = {
        ...target,
        stopLoss: newStopLoss,
        takeProfitLevels: newTakeProfits,
        lifecycleStatus: newStatus,
        version: updatedVersion,
        lastActionType: actionType,
        updatedAt: message.messageAt ?? new Date().toISOString(),
        relatedMessageIds,
      };

      const revision: SignalRevisionRecord = {
        id: randomUUID(),
        signalId: target.id,
        revisionNumber: updatedVersion,
        sourceMessageId: message.telegramMessageId,
        telegramMessageId: message.telegramMessageId,
        actionType,
        structuredInterpretation: observation,
        uncertainty: {
          warnings: observation.warnings,
          ambiguityReasons: observation.ambiguityReasons,
        },
        explanation: explanation + targetsText,
        createdAt: message.messageAt ?? new Date().toISOString(),
      };

      return {
        action: 'updated',
        signal: updatedSignal,
        revision,
        observation,
      };
    }

    return {
      action: 'unchanged',
      observation,
      reason: 'No applicable signal transition found.',
    };
  }

  private resolveTargetSignal(
    message: MessageContextInput,
    observation: SignalObservation,
    existingSignals: StoredSignal[],
  ):
    | { kind: 'unambiguous'; signal: StoredSignal }
    | { kind: 'ambiguous'; candidates: StoredSignal[] }
    | { kind: 'none' } {
    // 1. Explicit Reply-To Reference check
    if (message.replyToTelegramMessageId) {
      const match = existingSignals.find(
        (s) =>
          s.sourceId === message.sourceId &&
          (s.rootTelegramMessageId === message.replyToTelegramMessageId ||
            s.relatedMessageIds.includes(message.replyToTelegramMessageId!)),
      );
      if (match) {
        return { kind: 'unambiguous', signal: match };
      }
    }

    // 2. Same-Source Context Matching
    // Filter active signals from the same source
    const sourceActiveSignals = existingSignals.filter(
      (s) => s.sourceId === message.sourceId && ACTIVE_STATUSES.includes(s.lifecycleStatus),
    );

    // If observation has an explicit instrument, filter by that instrument
    const candidateSignals = observation.instrument
      ? sourceActiveSignals.filter((s) => s.instrument === observation.instrument)
      : sourceActiveSignals;

    if (candidateSignals.length === 1) {
      return { kind: 'unambiguous', signal: candidateSignals[0] };
    }

    if (candidateSignals.length > 1) {
      return { kind: 'ambiguous', candidates: candidateSignals };
    }

    return { kind: 'none' };
  }
}
