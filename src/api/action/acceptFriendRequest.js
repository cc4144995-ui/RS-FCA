/**
 * Accept one incoming friend request, by the requester's user ID.
 *
 * api.acceptFriendRequest(userID, callback?)  ->  Promise<{ userID, accepted: true }>
 *
 * Uses the same Relay/GraphQL pattern as addFriend. The confirm mutation's
 * doc_id can change when Facebook redeploys; set FCA_RM_FRIEND_CONFIRM_DOC_ID to
 * override the built-in default.
 */

"use strict";

const log = require("../../../func/logAdapter");
const { parseAndCheckLogin } = require("../../utils/client");
const { formatID, getSignatureID } = require("../../utils/format");

const CONFIRM_FRIENDLY_NAME = "FriendingCometFriendRequestConfirmMutation";
// doc_id of the confirm mutation, taken from the bot's acp.js (add) command.
// FCA_RM_FRIEND_CONFIRM_DOC_ID overrides it if Facebook changes it.
const DEFAULT_CONFIRM_DOC_ID = "3147613905362928";

module.exports = function (defaultFuncs, api, ctx) {
  return function acceptFriendRequest(userID, callback) {
    let resolveFunc;
    let rejectFunc;
    const returnPromise = new Promise(function (resolve, reject) {
      resolveFunc = resolve;
      rejectFunc = reject;
    });

    const handleCallback = (err, data) => {
      if (typeof callback === "function") callback(err, data);
      if (err) rejectFunc(err);
      else resolveFunc(data);
    };

    let requesterID;
    try {
      requesterID = formatID(userID);
    } catch (err) {
      handleCallback(err);
      return returnPromise;
    }
    if (!requesterID) {
      handleCallback(new Error("Invalid user ID"));
      return returnPromise;
    }

    const docID = process.env.FCA_RM_FRIEND_CONFIRM_DOC_ID || DEFAULT_CONFIRM_DOC_ID;
    const run = async function () {
      if (!ctx.fb_dtsg && typeof api?.refreshFb_dtsg === "function") {
        try {
          await api.refreshFb_dtsg();
        } catch (_) {
          // The request below returns the actionable Facebook error.
        }
      }

      const actorID = String(ctx.i_userID || ctx.userID);
      const form = {
        av: actorID,
        __aaid: "0",
        __user: actorID,
        __a: "1",
        __req: getSignatureID(),
        __comet_req: "15",
        fb_dtsg: ctx.fb_dtsg,
        jazoest: ctx.ttstamp || ctx.jazoest,
        lsd: ctx.fb_dtsg,
        __spin_t: String(Date.now()),
        __crn: "comet.fbweb.CometFriendingRoute",
        fb_api_caller_class: "RelayModern",
        fb_api_req_friendly_name: CONFIRM_FRIENDLY_NAME,
        server_timestamps: true,
        doc_id: docID,
        variables: JSON.stringify({
          input: {
            click_correlation_id: String(Date.now()),
            click_proof_validation_result: JSON.stringify({ validated: true }),
            friend_requester_id: String(requesterID),
            friending_channel: "FRIENDS_HOME_MAIN",
            actor_id: actorID,
            client_mutation_id: String(Math.floor(Math.random() * 100000))
          },
          scale: 1
        })
      };

      return defaultFuncs
        .post("https://www.facebook.com/api/graphql/", ctx.jar, form)
        .then(parseAndCheckLogin(ctx, defaultFuncs));
    };

    run()
      .then(function (resData) {
        if (!resData) throw new Error("Empty response from Facebook");

        const payload = resData.payload || resData.data || resData;
        const errorValue =
          resData.error ||
          resData.errors ||
          resData.errorDescription ||
          payload?.error ||
          payload?.err ||
          payload?.errorDescription;
        if (errorValue) {
          const error = new Error(
            typeof errorValue === "string"
              ? errorValue
              : errorValue.message || JSON.stringify(errorValue)
          );
          error.error = errorValue;
          error.res = resData;
          throw error;
        }

        return handleCallback(null, { userID: String(requesterID), accepted: true });
      })
      .catch(function (err) {
        log.error("acceptFriendRequest", err && err.message ? err.message : err);
        handleCallback(err);
      });

    return returnPromise;
  };
};
