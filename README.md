# fca-rm

Rahat Mahmud-এর FCA। লাইসেন্স: MIT (LICENSE ফাইল দেখুন)।

## ইনস্টল
GoatBot-এর মূল ফোল্ডারে রাখুন, তারপর:

    cd fca-rm && npm install

`bot/login/login.js`-এ: `require("../../fca-rm")`

## ব্যবহার

    api.sendMessage({ body: "Rahat Mahmud", effect: "fire" }, threadID);
    api.listEffects();

Node.js 18+ লাগবে। লগইন appState দিয়ে করুন।
