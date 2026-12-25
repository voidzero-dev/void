import { expectTypeOf } from 'vite-plus/test';
import type {
  SandboxClient,
  SandboxProcess,
  VoidSandboxOptions,
} from '../../src/runtime/sandbox/index.ts';

declare const sandboxClient: SandboxClient;
declare const process: SandboxProcess;
expectTypeOf(sandboxClient.exec(['work'])).toEqualTypeOf<Promise<SandboxProcess>>();
expectTypeOf(sandboxClient.run(['work'])).toEqualTypeOf<Promise<ExecOutput>>();
expectTypeOf(sandboxClient.files.readFile('/data')).toEqualTypeOf<Promise<Response>>();
expectTypeOf(process.exitCode).toEqualTypeOf<Promise<number>>();
expectTypeOf(process.output()).toEqualTypeOf<Promise<ExecOutput>>();

const sizes: Array<VoidSandboxOptions['instanceType']> = [
  undefined,
  'basic',
  { vcpu: 1, memoryMib: 8192, diskMb: 10_000 },
  // @ts-expect-error -- Not one of Cloudflare's sizes.
  'huge',
  // @ts-expect-error -- A size in numbers needs all three.
  { vcpu: 1, memoryMib: 8192 },
];
void sizes;
