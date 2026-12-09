// Demo file for "Convert to logger": run
// "LogLens: Convert Logs in File to Logger" and LogLens will rewrite the
// console calls to logger.* without duplicating this import.
import { logger } from './logger';

export function demoConvert(): void {
  console.log('converted to logger.debug');
  console.info('converted to logger.info');
  console.warn('converted to logger.warn');
  console.error('converted to logger.error');
  logger.debug('already a logger call — untouched');
}
