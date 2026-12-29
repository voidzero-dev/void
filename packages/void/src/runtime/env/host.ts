/**
 * `void/_env`, the env module of the Void that built the app. Only code that Void generates for the
 * app imports it: the Worker and server entries, the framework wrappers and `void/db`. A dependency
 * that brings its own version of Void loads `runtime.ts` through modules such as `void/auth`, but
 * never this one, so only the app's version says here that its `void/db` knows the requests that
 * `beginRequest()` starts.
 */
import { allowBeginRequest } from '../request-scope.ts';

export * from './runtime.ts';

allowBeginRequest();
