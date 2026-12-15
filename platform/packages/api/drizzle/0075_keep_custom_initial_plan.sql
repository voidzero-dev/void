-- Self-hosted installations defaulted new accounts to the unlimited `custom` plan until an
-- operator saved a plan catalog. New installations now default to the bounded `standard` plan.
-- Save the catalog an existing installation already had, so its signup default stays `custom`.
-- Only installations managed by the Void CLI (which creates __void_platform_installation before
-- migrating) used `custom`; installations without accounts are new and get `standard`.
-- Limits added after the first catalog are left out: every runtime since then fills them in, and
-- a runtime from before them requires exactly these keys while it still serves the upgrade.
INSERT INTO "platform_settings" ("key", "value")
SELECT 'plans:catalog', '{
  "revision": 0,
  "defaultPlanId": "custom",
  "plans": [
    {
      "id": "free",
      "name": "free",
      "archived": false,
      "limits": {
        "requestsPerMonth": 3000000,
        "cpuMsPerRequest": 10,
        "maxCpuMsPerRequest": 10,
        "subRequestsPerInvocation": 50,
        "deploysPerDay": 100,
        "d1StorageBytes": 1073741824,
        "r2StorageBytes": 5368709120,
        "kvStorageBytes": 1073741824,
        "aiNeuronsPerMonth": 100000,
        "retainedDeployments": 1,
        "sandboxRuntimeSecondsPerMonth": 1,
        "sandboxMaxConcurrentInstances": 1,
        "concurrentBuilds": 1,
        "buildTimeoutMinutes": 10
      },
      "buildInstanceType": "standard-3",
      "allowShortSlugs": false
    },
    {
      "id": "solo",
      "name": "solo",
      "archived": false,
      "limits": {
        "requestsPerMonth": 10000000,
        "cpuMsPerRequest": 30,
        "maxCpuMsPerRequest": 30000,
        "subRequestsPerInvocation": 50,
        "deploysPerDay": 500,
        "d1StorageBytes": 5368709120,
        "r2StorageBytes": 26843545600,
        "kvStorageBytes": 5368709120,
        "aiNeuronsPerMonth": 300000,
        "retainedDeployments": 5,
        "sandboxRuntimeSecondsPerMonth": 108000,
        "sandboxMaxConcurrentInstances": 2,
        "concurrentBuilds": 2,
        "buildTimeoutMinutes": 15
      },
      "buildInstanceType": "standard-4",
      "allowShortSlugs": true
    },
    {
      "id": "pro",
      "name": "pro",
      "archived": false,
      "limits": {
        "requestsPerMonth": 100000000,
        "cpuMsPerRequest": 50,
        "maxCpuMsPerRequest": 30000,
        "subRequestsPerInvocation": 1000,
        "deploysPerDay": 3000,
        "d1StorageBytes": 10737418240,
        "r2StorageBytes": 107374182400,
        "kvStorageBytes": 26843545600,
        "aiNeuronsPerMonth": 500000,
        "retainedDeployments": 25,
        "sandboxRuntimeSecondsPerMonth": 720000,
        "sandboxMaxConcurrentInstances": 10,
        "concurrentBuilds": 3,
        "buildTimeoutMinutes": 15
      },
      "buildInstanceType": "standard-4",
      "allowShortSlugs": true
    },
    {
      "id": "standard",
      "name": "standard",
      "archived": false,
      "builtin": true,
      "limits": {
        "requestsPerMonth": 100000000,
        "cpuMsPerRequest": 50,
        "maxCpuMsPerRequest": 30000,
        "subRequestsPerInvocation": 1000,
        "deploysPerDay": 3000,
        "d1StorageBytes": 10737418240,
        "r2StorageBytes": 107374182400,
        "kvStorageBytes": 26843545600,
        "aiNeuronsPerMonth": 500000,
        "retainedDeployments": 25,
        "sandboxRuntimeSecondsPerMonth": 720000,
        "sandboxMaxConcurrentInstances": 10,
        "concurrentBuilds": 3,
        "buildTimeoutMinutes": 15
      },
      "buildInstanceType": "standard-4",
      "allowShortSlugs": true
    },
    {
      "id": "sponsored",
      "name": "sponsored",
      "archived": false,
      "limits": {
        "requestsPerMonth": 0,
        "cpuMsPerRequest": 50,
        "maxCpuMsPerRequest": 30000,
        "subRequestsPerInvocation": 1000,
        "deploysPerDay": 0,
        "d1StorageBytes": 0,
        "r2StorageBytes": 0,
        "kvStorageBytes": 0,
        "aiNeuronsPerMonth": 0,
        "retainedDeployments": 0,
        "sandboxRuntimeSecondsPerMonth": 0,
        "sandboxMaxConcurrentInstances": 0,
        "concurrentBuilds": 6,
        "buildTimeoutMinutes": 20
      },
      "buildInstanceType": "standard-4",
      "allowShortSlugs": true
    },
    {
      "id": "custom",
      "name": "custom",
      "archived": false,
      "limits": {
        "requestsPerMonth": 0,
        "cpuMsPerRequest": 0,
        "maxCpuMsPerRequest": 0,
        "subRequestsPerInvocation": 0,
        "deploysPerDay": 0,
        "d1StorageBytes": 0,
        "r2StorageBytes": 0,
        "kvStorageBytes": 0,
        "aiNeuronsPerMonth": 0,
        "retainedDeployments": 0,
        "sandboxRuntimeSecondsPerMonth": 0,
        "sandboxMaxConcurrentInstances": 0,
        "concurrentBuilds": 0,
        "buildTimeoutMinutes": 0
      },
      "buildInstanceType": "standard-4",
      "allowShortSlugs": true
    }
  ],
  "reconciliation": null
}'::jsonb
WHERE to_regclass('public.__void_platform_installation') IS NOT NULL
  AND EXISTS (SELECT 1 FROM "users")
ON CONFLICT ("key") DO NOTHING;
