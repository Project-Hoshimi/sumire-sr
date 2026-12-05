/**
 * Division (league) status. This server does not run divisions yet: the list
 * is empty and ReasonType 1 (DivisionCannotMoveReasonType NotAffiliate) tells
 * the client the player cannot move (this server has no guild/company system).
 */
import { register } from './handlers.ts';
import type { Decoded } from '@sumire-sr/protocol/runtime/proto.ts';

const COMMON_RESPONSE_MSG = 'Solis.Common.Proto.Api.CommonResponse';
const UPDATED_DATA_MSG = 'Solis.Common.Proto.Api.UpdatedData';
const DELETED_DATA_MSG = 'Solis.Common.Proto.Api.DeletedData';

register(
  'Division:List',
  async () => ({
    __msg: 'Solis.Common.Proto.Api.DivisionListResponse',
    Divisions: [],
    ReasonType: 1,
    CommonResponse: {
      __msg: COMMON_RESPONSE_MSG,
      UpdatedData: { __msg: UPDATED_DATA_MSG },
      DeletedData: { __msg: DELETED_DATA_MSG },
    },
  } as Decoded),
  { ownsState: true },
);
