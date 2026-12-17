"""Extend the private test bundle in the hosted agent's scratch directory only."""
from pathlib import Path
import sys


def replace(file, anchor, content):
    path = Path("checks") / file
    source = path.read_text()
    if source.count(anchor) != 1:
        raise RuntimeError("Client fixture version mismatch")
    path.write_text(source.replace(anchor, content))


if sys.argv[1] == "BuildSimulator":
    replace("ios-check.swift", 'let answer = try await say(tap("Both", in: noSave))', '''
            let flags = ProcessInfo.processInfo.environment
            let answer = try await say(flags["OH_JOURNEY"] == "both_please" ? "Both please" : tap("Both", in: noSave))
            if flags["OH_EXERCISE"] == "exercise" {
                let proof = try XCTUnwrap(answer.feedbackToken)
                let note = "Synthetic gamma test. iOS button is hidden behind the keyboard on iPhone."
                try await client.rate(proof, helpful: false, detail: note)
                try await client.rate(proof, helpful: false, detail: note)
            }
            if let prompt = flags["OH_PROMPT"], !prompt.isEmpty {
                let result = try await say(prompt)
                XCTAssertFalse(result.reply.isEmpty)
                if let kind = flags["OH_EXPECT"], !kind.isEmpty { XCTAssertEqual(result.nextStep?.kind, kind) }
            }
    ''')
elif sys.argv[1] == "Android":
    replace("android-check/MrOneHookRefinementTest.kt",
        'val both = say(requireNotNull(actions.first {it.title == "Both"}.question))', '''
                val both = say(if (System.getenv("OH_JOURNEY") == "both_please") "Both please"
                    else requireNotNull(actions.first {it.title == "Both"}.question))
                if (System.getenv("OH_EXERCISE") == "exercise") {
                    val vote = club.onehook.api.mronehook.model.SubmitChatFeedbackRequestContent(
                        requireNotNull(both.feedbackToken), false,
                        "Synthetic gamma test. Android feedback toolbar button crashes the Android app on tap.")
                    repeat(2) { check(service.submitChatFeedback(vote).bodyOrThrow().accepted == true) }
                }
                val prompt = System.getenv("OH_PROMPT").orEmpty()
                if (prompt.isNotBlank()) {
                    val result = say(prompt)
                    assertTrue(result.reply.isNotBlank())
                    val kind = System.getenv("OH_EXPECT").orEmpty()
                    if (kind.isNotBlank()) assertEquals(kind, result.nextStep?.kind)
                }
    ''')
elif sys.argv[1] == "Web":
    replace("web-check.mjs", 'const response = await result;', '''
    const response = await result;
    if (process.env.OH_EXERCISE === 'exercise') {
      const auth = await response.request().headerValue('authorization');
      assert.ok(auth && auth.startsWith('Bearer '));
      send.vote = async (answer, detail) => {
        assert.ok(answer.feedbackToken);
        for (let i=0; i<2; i++) {
          const r = await page.request.post('https://chatbot.gamma.onehook.club/api/member/product-connection-chat/feedback', {
            headers: {authorization:auth}, maxRedirects:0,
            data: {feedbackToken:answer.feedbackToken, helpful:false, detail},
          });
          assert.equal(r.status(),200);
          assert.ok((await r.json()).accepted);
        }
      };
    }
    ''')
    replace("web-check.mjs", "const both = await send('Both',", """const both = process.env.OH_JOURNEY === 'both_please'
      ? await send('Both please') : await send('Both',""")
    replace("web-check.mjs", "console.log('Chrome rendered no-save journey passed');", """
    if (process.env.OH_EXERCISE === 'exercise') {
      await send.vote(both, 'Synthetic gamma test. The web browser display truncates the feedback button in Chrome.');
      await send('Find someone who likes ice cream');
      await send('Hiking');
      await send("Don't save");
      const polite = await send('Both please');
      if (polite.nextStep?.topics?.join('|') !== 'ice cream|hiking') {
        await send.vote(polite, 'Mr OneHook loses the two pending interests when I type Both please. Keep both choices and do not save.');
        console.log('Observed and reported polite selection regression');
      }
    }
    if (process.env.OH_PROMPT) {
      const check = await send(process.env.OH_PROMPT);
      assert.ok(check.content);
      if (process.env.OH_EXPECT) assert.equal(check.nextStep?.kind,process.env.OH_EXPECT);
    }
    console.log('Chrome rendered no-save journey passed');
    """)
else:
    raise ValueError("Unrecognized platform")
