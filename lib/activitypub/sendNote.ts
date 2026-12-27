import { AP } from 'activitypub-core-types';
import { firestore } from '../firestore.js';
import { OrderedCollection } from 'activitypub-core-types/lib/activitypub/index.js';
import { sendSignedRequest } from './utils/sendSignedRequest.js';
import { fetchActorInformation } from './utils/fetchActorInformation.js';
import { BlockedRequestError, isSafeFederationUrl } from './utils/guardedFetch.js';
import { logSafeText, logSafePeerId } from './utils/logSafe.js';

const db = firestore();

/*
  A follower whose inbox is not a publicly addressed HTTPS URL is not a peer we
  can deliver to, and it is not a record worth keeping: drop it. This is the
  same policy follow acceptance applies (validateFollowerInbox), so a record can
  only reach the registry by passing it and is dropped here when its name later
  stops being public. A DNS lookup that fails outright keeps the follower,
  because an unresolvable name can be transient.
*/
async function pruneFollower(ref: { delete(): Promise<void> }) {
  try {
    await ref.delete();
    console.log("Pruned follower with an unsafe inbox");
  } catch (ex) {
    console.log("Could not prune follower", ex);
  }
}

/*
  Sends the newest note in the outbox to every follower, unless it was the last
  one sent. worker/index.ts runs this hourly; there is no HTTP route to it.
*/
export async function sendLatestNote(outbox: OrderedCollection): Promise<void> {
  const configCollection = db.collection('config');
  const configRef = configCollection.doc("config");
  const config = await configRef.get();

  if (config.exists == false) {
    // Config doesn't exist, make something
    await configRef.set({
      "lastId": ""
    });
  }

  const configData = config.data();
  let lastId = "";
  if (configData != undefined) {
    lastId = configData.lastId;
  }

  const followersCollection = db.collection('followers');
  const followersQuerySnapshot = await followersCollection.get();

  let lastSuccessfulSentId = "";

  for (const followerDoc of followersQuerySnapshot.docs) {
    const follower = followerDoc.data();
    try {
      const actorUrl = (typeof follower.actor == "string") ? follower.actor : follower.actor.id;
      console.log(`Fetching actor information for ${logSafePeerId(actorUrl)}`)
      const actorInformation = await fetchActorInformation(actorUrl);
      if (actorInformation == undefined) {
        // We can't send to this actor, so skip the actor. We should log it.
        continue;
      }
    
      if (actorInformation.inbox == undefined) { 
        console.log(
          `Actor ${logSafePeerId(actorUrl)} doesn't have an inbox, so we can't send to them.`
        );
        continue;
      }
      let actorInbox: URL;
      try {
        actorInbox = new URL(actorInformation.inbox.toString());
      } catch {
        await pruneFollower(followerDoc.ref);
        continue;
      }

      // Re-validate at send time: the inbox is follower-controlled data, and it
      // may have been stored before this check existed. Anything that is not a
      // public HTTPS address must never receive a signed activity.
      // See lib/activitypub/utils/guardedFetch.js.
      if (!isSafeFederationUrl(actorInbox)) {
        await pruneFollower(followerDoc.ref);
        continue;
      }

      for (const iteIdx in (<AP.EntityReference[]>outbox.orderedItems)) {
        // We have to break somewhere... do it after the first.
        const item = (<AP.EntityReference[]>outbox.orderedItems)[iteIdx];
       
        console.log(`Checking ID ${item.id}, ${lastId}`);
        if (item.id == `${lastId}`) {
          lastSuccessfulSentId = item.id;
          // We've already posted this, don't try and send it again.
          console.log(`${item.id} has already been posted - don't attempt`)
          break;
        }
       
        if (item.object != undefined) {
          // We might not need this.
          item.object.published = (new Date()).toISOString();
        }

        // Item will be an entity, i.e, { Create { Note } }
        try {
          console.log(`Sending to ${logSafePeerId(actorInbox)}`);

          const response = await sendSignedRequest(actorInbox, <AP.Activity> item);
          console.log(`Send result: ${logSafePeerId(actorInbox)}`, response.status, response.statusText, logSafeText(await response.text()));

          // It's not been sent.
          lastSuccessfulSentId = item.id; // we shouldn't really set this every time.
        } catch (sendSignedError) {
          console.log("Error sending signed request", sendSignedError)
          // The inbox resolved to a private address (or stopped being a safe
          // URL) at send time - the same refusal acceptance makes, so do not
          // keep a follower we will never deliver to. Only that reason prunes:
          // an unresolvable name or a slow peer is transient.
          if (sendSignedError instanceof BlockedRequestError && sendSignedError.reason === 'private-address') {
            await pruneFollower(followerDoc.ref);
          }
        }

        break; // At some point we might want to post more than one post, so remove this.
      }
    } catch (ex) {
      console.log("Error", ex);
    }
  }

  await configRef.set({
    "lastId": lastSuccessfulSentId
  });
}
