 import mongoose from "mongoose";

 const UserScehema = new mongoose.Schema({
    name:{type:String,required:true,trim:true, maxlength:100},
    email:{type:String, required:true, trim:true, maxlength:200, lowercase:true},
    passwordHash:{type:String, required: true}
 },{timestamps:true})

 export const User = mongoose.model('user',UserScehema)