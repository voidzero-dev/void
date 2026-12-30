/**
 * Lets `beginRequest()` begin requests in this Worker or server, for every copy of Void in it. Only
 * the app's version of Void loads it, never a dependency that brings its own, so it says that the
 * app's `void/db` knows the requests that `beginRequest()` starts. `void/_env` loads it in the
 * entries that Void generates, and the Vite plugin in a Worker whose entry the app wrote.
 */
import { allowBeginRequest } from './request-scope.ts';

allowBeginRequest();
