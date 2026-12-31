// Lambda against the live API: a server made with sshKeys is logged in to
// by each key named, and a user made over that session logs in too
// (src/testing/sshLive.ts). Rents a GPU VM for a few minutes. Runs only when
// asked, with the key in .env.test:
//   npm run test:live -- lambda LambdaSsh

import { describeLiveSsh } from '../../testing/sshLive';

describeLiveSsh('lambda');
