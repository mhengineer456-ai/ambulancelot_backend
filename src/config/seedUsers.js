const { hashPassword } = require('../utils/auth');

const EXISTING_USERS = [
  ['ss001', 'supervisor1', '123456', 'Monu', 'Stitching', 'Morning', 'Supervisor'],
  ['ss002', 'supervisor2', '2475', 'Sanjay', 'Stitching', 'Evening', 'Supervisor'],
  ['ss004', 'supervisor4', '9988', 'Rohit', 'Stitching', 'Morning', 'Supervisor'],
  ['ss005', 'supervisor5', '1988', 'Sonu', 'Stitching', 'Quality', 'Supervisor'],
  ['ss09', 'supervisor9', '1000', 'Amit', 'Stitching', 'Morning', 'Supervisor'],
  ['ss10', 'supervisor10', '111', 'Parmod', 'Packing', 'Morning', 'Supervisor'],
  ['ss11', 'supervisor11', '112', 'Chavinath', 'Packing', 'Morning', 'Supervisor'],
  ['ss12', 'supervisor12', '9877', 'Aman Overlock', 'Ovelock', 'Morning', 'Supervisor'],
  ['ss13', 'supervisor13', '7355', 'Ankit Overlock', 'Ovelock', 'Morning', 'Supervisor'],
  ['ss14', 'supervisor14', '115', 'Jainhosiery', 'Stitching', 'Morning', 'Supervisor'],
  ['ss15', 'supervisor15', '11', 'Vinay', 'Stitching', 'Morning', 'Supervisor'],
  ['ss16', 'supervisor16', '8844', 'Kundan', 'Stitching', 'Morning', 'Supervisor'],
  ['ss17', 'supervisor17', '13', 'Kamal', 'Stitching', 'Morning', 'Supervisor'],
  ['ss18', 'supervisor18', '14', 'Ramesh', 'Stitching', 'Morning', 'Supervisor'],
  ['ss19', 'supervisor19', '15', 'Ganesh', 'Stitching', 'Morning', 'Supervisor'],
  ['ss20', 'supervisor20', '16', 'Sahib', 'Stitching', 'Morning', 'Supervisor'],
  ['ss21', 'supervisor21', '8569', 'Jaybir', 'KajButton', 'Morning', 'Supervisor'],
  ['ss22', 'supervisor22', '1996', 'Ejaj', 'Stitching', 'Morning', 'Supervisor'],
  ['ss23', 'supervisor23', '18', 'Santu', 'Stitching', 'Morning', 'Supervisor'],
  ['ss25', 'supervisor25', '12', 'Dushyant', 'Stitching', 'Morning', 'Supervisor'],
  ['ss26', 'supervisor26', '1111', 'SHEELAGURU', 'Stitching', 'Morning', 'Supervisor'],
  ['ss27', 'supervisor27', '10025', 'Mohit Goyal', 'Admin', 'Morning', 'Admin'],
  ['ss28', 'supervisor28', '12056', 'Namin Jain', 'CRM', 'Morning', 'Supervisor'],
  ['ss29', 'supervisor29', '999', 'Abul Kalam', 'Stitching', 'Morning', 'Supervisor'],
  ['ss30', 'supervisor30', '19', 'Nazim azim', 'Stitching', 'Morning', 'Supervisor'],
  ['SS32', 'supervisor31', '1112', 'SAMPLE', 'Stitching', 'Morning', 'Supervisor'],
  ['ss33', 'supervisor32', '113', 'Pintu (Packing)', 'Packing', 'Morning', 'Supervisor'],
  ['ss34', 'supervisor33', '114', 'Karan', 'Packing', 'Morning', 'Supervisor'],
  ['ss35', 'supervisor34', '115', 'Ram Chander', 'Packing', 'Morning', 'Supervisor'],
  ['ss36', 'supervisor35', '116', 'Narinder', 'Packing', 'Morning', 'Supervisor'],
  ['ss37', 'supervisor36', '117', 'Yuvraj', 'Packing', 'Morning', 'Supervisor'],
  ['ss38', 'supervisor37', '118', 'Md Saqib', 'Packing', 'Morning', 'Supervisor'],
  ['ss40', 'supervisor39', '11520', 'SUSHANT ELASTIC', 'Elastic', 'Morning', 'Supervisor'],
  ['ss41', 'supervisor40', '1163', 'Ram Feedup', 'Feed Up', 'Morning', 'Supervisor'],
  ['ss43', 'supervisor42', '789', 'Ajayshah', 'Washing', 'Morning', 'Supervisor'],
  ['ss44', 'supervisor43', 'Krishna1996', 'Krishna', 'Folding', 'Morning', 'Supervisor'],
  ['ss45', 'supervisor44', 'Krishna1996', 'Krishna', 'Elastic', 'Morning', 'Supervisor'],
  ['ss46', 'supervisor45', '222333', 'Mohan Press', 'Press', 'Morning', 'Supervisor'],
  ['ss47', 'supervisor46', '2001', 'Umar Feedup', 'Feed Up', 'Morning', 'Supervisor'],
  ['ss48', 'supervisor47', '2', 'Md Shamshad', 'Filling', 'Morning', 'Supervisor'],
  ['ss49', 'supervisor48', '8452', 'Javed', 'Stitching', 'Morning', 'Supervisor'],
  ['SS50', 'supervisor49', '8453', 'Milan singh', 'Stitching', 'Morning', 'Supervisor'],
  ['SS51', 'supervisor50', '8454', 'Najam', 'Stitching', 'Morning', 'Supervisor'],
  ['ss52', 'supervisor51', '2001', 'Monu Master ji', 'Cutting', 'Morning', 'Supervisor'],
  ['ss53', 'supervisor52', '2002', 'Rahul Master', 'Cutting', 'Morning', 'Supervisor'],
  ['ss54', 'supervisor53', '2003', 'Aslam Master', 'Cutting', 'Morning', 'Supervisor'],
  ['ss55', 'supervisor54', '2004', 'Pintu', 'Manager', 'Morning', 'Manager'],
  ['ss56', 'supervisor55', '2005', 'Amit', 'Embroidery', 'Morning', 'Supervisor'],
  ['ss57', 'supervisor56', '2005', 'Amit', 'Printing', 'Morning', 'Supervisor'],
  ['ss58', 'supervisor57', '2007', 'Varun Goyal', 'Admin', 'Morning', 'Admin'],
  ['ss59', 'supervisor58', '2008', 'Md Sabir Mansuri', 'Stitching', 'Morning', 'Supervisor'],
  ['ss60', 'supervisor59', '2009', 'Deepak', 'Manager', 'Morning', 'Manager'],
  ['ss61', 'supervisor60', '2010', 'Sahil', 'Manager', 'Morning', 'Manager'],
  ['ss62', 'supervisor61', '2011', 'Ea', 'Ea', 'Morning', 'Manager'],
  ['ss63', 'supervisor62', '2012', 'Vikas', 'Fabric', 'Morning', 'Supervisor'],
  ['ss64', 'supervisor63', '2013', 'Rashmi', 'Accessory', 'Morning', 'Supervisor'],
  ['ss65', 'supervisor64', '2014', 'Pooja', 'Accessory', 'Morning', 'Supervisor'],
];

async function seedUsers(pool) {
  const rows = EXISTING_USERS.map(([empId, username, rawPass, fullName, dept, shift, pos]) => {
    const role = ['admin', 'manager', 'head', 'ea'].includes(pos.toLowerCase()) ? 'admin' : 'operator';
    return [empId, username, hashPassword(rawPass), fullName, dept, shift, pos, role];
  });

  await pool.query(
    `INSERT IGNORE INTO users
      (emp_id, username, password_hash, full_name, department, shift, position, role)
     VALUES ?`,
    [rows]
  );
}

module.exports = {
  EXISTING_USERS,
  seedUsers,
};
