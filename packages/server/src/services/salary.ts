/**
 * Salary:Pay stub.
 *
 * A payroll port is needed (solis-server makino/salary): attendance tracking,
 * the monthly payslip, and the reset that lets a month be paid. Until then
 * `Salary:GetPayslip` returns no payslips, so no month has recorded attendance
 * and every pay request is refused exactly as solis-server `salary/pay.go` does
 * when there is no salary row.
 */
import { register } from './handlers.ts';
import { RpcError, GRPC_STATUS } from './errors.ts';

register(
  'Salary:Pay',
  async () => {
    throw new RpcError(
      'Salary:Pay: no attendance was recorded for that month',
      GRPC_STATUS.FAILED_PRECONDITION,
    );
  },
  { ownsState: true },
);
