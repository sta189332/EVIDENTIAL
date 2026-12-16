# EVIDENTIAL TypeScript metadata verifier

Studio uses the embedded verifier when `VERIFIER_URL` is empty or unset. The same service exposes its existing POST route through a standalone Node adapter and a separately deployable AWS IAM Function URL adapter. Use Node.js 24 or newer.

## Start and validate

From the Studio directory:

```powershell
npm ci
npm --prefix metadata-verifier ci
npm --prefix metadata-verifier run check
npm --prefix metadata-verifier test
npm test
```

Run Studio with `npm start`. Run `npm --prefix metadata-verifier start` for the standalone verifier at `http://127.0.0.1:8000/api/v1/verify-metadata`. Run `npm --prefix metadata-verifier run build` to produce the Lambda payload in `metadata-verifier/dist`. The runtime uses no additional npm dependencies.

## Migration deliverables

| Plan deliverable | Location |
| --- | --- |
| 1. Architecture decision record | [AWS decision and alternatives](docs/Architecture_Decision_Record.md) |
| 2. Cost comparison | [Hosting cost model and official sources](docs/Hosting_Cost_Comparison.md) |
| 3. Migration checklist | [R functions and TypeScript mapping](docs/Migration_Checklist.md) |
| 4. Runnable TypeScript service | [Service](service.ts), [providers](providers.ts), [scholarly policy](policy.ts), [local adapter](local.mjs), [Lambda adapter](lambda.mjs) |
| 5. API documentation | [Request and response contract](docs/API.md) |
| 6. Test report and acceptance criteria | [Results](docs/Test_Report.md) and [reproduction guide](test/README.md) |
| 7. Deployment guide | [Authorised release steps](docs/Operations.md#prepare-an-authorised-aws-lambda-release) |
| 8. Cost controls | [Enforced limits](docs/Operations.md#cost-and-service-limits) |
| 9. Risk register | [Risks and release checks](docs/Risk_Register.md) |
| 10. Rollback guide | [Restore the R service or prior Lambda version](docs/Operations.md#roll-back) |

The original R files are preserved under [r-service](../r-service). Prior saved audits retain their original evidence. The implementation and test reports cover local validation. The release guide lists the signed Studio caller and live provider measurements still needed for cloud use.
