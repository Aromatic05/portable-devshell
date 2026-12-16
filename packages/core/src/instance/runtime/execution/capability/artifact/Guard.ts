import type { WorkerArtifactApi } from "@portable-devshell/shared";

export function guardArtifact(
    artifact: WorkerArtifactApi,
    assertReady: () => void,
): WorkerArtifactApi {

    return {
        commitDirectory: async (input) => {
            assertReady();
            return await artifact.commitDirectory(input);
        },
        inspectDirectory: async (artifactId) => {
            assertReady();
            return await artifact.inspectDirectory(artifactId);
        },
        listDirectories: async () => {
            assertReady();
            return await artifact.listDirectories();
        },
        retainText: async (text) => {
            assertReady();
            return await artifact.retainText(text);
        },
        abortArtifactReceive: async (receiveId) => {
            assertReady();
            await artifact.abortArtifactReceive(receiveId);
        },
        beginArtifactReceive: async (input, signal) => {
            assertReady();
            return await artifact.beginArtifactReceive(input, signal);
        },
        closeArtifactPayload: async (payloadId) => {
            assertReady();
            await artifact.closeArtifactPayload(payloadId);
        },
        finishArtifactReceive: async (receiveId, options) => {
            assertReady();
            return await artifact.finishArtifactReceive(receiveId, options);
        },
        openArtifactPayload: async (input, signal) => {
            assertReady();
            return await artifact.openArtifactPayload(input, signal);
        },
        readArtifactPayload: async (input, signal) => {
            assertReady();
            return await artifact.readArtifactPayload(input, signal);
        },
        writeArtifactReceive: async (input, signal) => {
            assertReady();
            return await artifact.writeArtifactReceive(input, signal);
        },
        ...(artifact.openArtifactDirectReceive === undefined
            ? {}
            : {
                  openArtifactDirectReceive: async (input, signal) => {
                      assertReady();
                      return await artifact.openArtifactDirectReceive!(
                          input,
                          signal,
                      );
                  },
              }),
        ...(artifact.closeArtifactDirectReceive === undefined
            ? {}
            : {
                  closeArtifactDirectReceive: async (receiverId) => {
                      assertReady();
                      await artifact.closeArtifactDirectReceive!(receiverId);
                  },
              }),
        ...(artifact.pushArtifactPayloadDirect === undefined
            ? {}
            : {
                  pushArtifactPayloadDirect: async (input) => {
                      assertReady();
                      return await artifact.pushArtifactPayloadDirect!(input);
                  },
              }),
        ...(artifact.renewOperationLease === undefined
            ? {}
            : {
                  renewOperationLease: async (leaseId, ttlMs) => {
                      assertReady();
                      await artifact.renewOperationLease!(leaseId, ttlMs);
                  },
              }),
        ...(artifact.revokeOperationLease === undefined
            ? {}
            : {
                  revokeOperationLease: async (leaseId) => {
                      assertReady();
                      await artifact.revokeOperationLease!(leaseId);
                  },
              }),
    };
}
